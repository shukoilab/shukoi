import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseCliArgs, scaffoldProject } from '../../src/cli.js';
import { createApp, defineEndpoint, respond, UnauthorizedError } from '../../src/index.js';
import { mcpPlugin } from '../../src/mcp.js';
import { openApiPlugin } from '../../src/openapi.js';

describe('OpenAPI, MCP & CLI plugins', () => {
  it('serves cached OpenAPI 3.1 spec with ETag 304 and Scalar docs', async () => {
    const app = await createApp({
      meta: { title: 'Docs API', version: '1.0.0' },
      environment: { mode: 'test' },
      openapi: {
        enabled: true,
        specPath: '/openapi.json',
        version: '3.1.0',
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
      docs: {
        enabled: true,
        path: '/docs',
        ui: 'scalar',
      },
    })
      .register(
        defineEndpoint({
          id: 'getUser',
          method: 'get',
          path: '/users/:id',
          summary: 'Get user',
          input: { params: z.object({ id: z.string() }) },
          output: z.object({ id: z.string() }),
          handler: ({ params }) => respond.ok({ id: params.id }),
        }),
      )
      .usePlugin(openApiPlugin())
      .build();

    const specRes = await app.request('/openapi.json');
    expect(specRes.status).toBe(200);
    const etag = specRes.headers.get('etag');
    expect(etag).toBeTruthy();

    const specJson = (await specRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(specJson.openapi).toBe('3.1.0');
    expect(specJson.paths['/users/{id}']).toBeDefined();

    const cachedRes = await app.request('/openapi.json', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(cachedRes.status).toBe(304);

    const docsRes = await app.request('/docs');
    expect(docsRes.status).toBe(200);
    expect(await docsRes.text()).toContain('scalar');

    await app.dispose();
  });

  it('supports Swagger UI and OpenAPI 3.0.3', async () => {
    const app = await createApp({
      meta: { title: 'Swagger API', version: '1.0.0' },
      environment: { mode: 'test' },
      openapi: { enabled: true, version: '3.0.3' },
      docs: { enabled: true, ui: 'swagger' },
    })
      .usePlugin(openApiPlugin())
      .build();

    const spec = (await (await app.request('/openapi.json')).json()) as { openapi: string };
    expect(spec.openapi).toBe('3.0.3');

    const docsRes = await app.request('/docs');
    expect(docsRes.status).toBe(200);
    expect(await docsRes.text()).toContain('swagger');

    await app.dispose();
  });

  it('handles stateless MCP requests without crashing on 2nd request and enforces HTTP/MCP auth & rate-limit parity', async () => {
    const app = await createApp({
      meta: { title: 'MCP API', version: '1.0.0' },
      environment: { mode: 'test' },
      security: { rateLimit: false },
      mcp: {
        enabled: true,
        path: '/mcp',
        mode: 'stateless',
        policy: 'read-only',
        allowedOrigins: ['https://trusted.local'],
      },
    })
      .register(
        defineEndpoint({
          id: 'secretTool',
          method: 'get',
          path: '/secret/:id',
          summary: 'Read secret',
          input: { params: z.object({ id: z.string() }) },
          output: z.object({ id: z.string(), secret: z.string() }),
          guard: (ctx) => {
            if (ctx.headers.get('authorization') !== 'Bearer mcp-secret') {
              throw new UnauthorizedError('Missing MCP bearer token');
            }
            return { id: 'agent-1', scopes: ['read:secrets'] };
          },
          requiredScopes: ['read:secrets'],
          rateLimit: { limit: 1, windowMs: 60_000 },
          handler: ({ params }) => respond.ok({ id: params.id, secret: 'ok' }),
        }),
      )
      .usePlugin(mcpPlugin())
      .build();

    // Disallowed Origin blocked
    const badOrigin = await app.request('/mcp', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    expect(badOrigin.status).toBe(403);

    const mcpHeaders = {
      origin: 'https://trusted.local',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    const callToolPayload = (id: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'secretTool', arguments: { id: '42' } },
      });

    // 1st stateless MCP call without auth -> returns MCP error (401 parity)
    const r1 = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: callToolPayload(1),
    });
    expect(r1.status).toBe(200);
    const t1 = await r1.text();
    expect(t1).toContain('ERR_UNAUTHORIZED');

    // 2nd stateless MCP call WITH auth -> succeeds (proves no 2nd-request crash!)
    const r2 = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, authorization: 'Bearer mcp-secret' },
      body: callToolPayload(2),
    });
    expect(r2.status).toBe(200);
    const t2 = await r2.text();
    expect(t2).toContain('ok');

    // 3rd stateless MCP call WITH auth -> hits per-endpoint rate limit (429 parity)
    const r3 = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, authorization: 'Bearer mcp-secret' },
      body: callToolPayload(3),
    });
    expect(r3.status).toBe(200);
    const t3 = await r3.text();
    expect(t3).toContain('ERR_RATE_LIMITED');

    await app.dispose();
  });

  it('parses CLI flags and atomically scaffolds Node + Docker + Cloudflare projects', async () => {
    const parsed = parseCliArgs([
      'init',
      'my-api',
      '--runtime',
      'node',
      '--docker',
      '--openapi',
      '--docs',
      'scalar',
      '--mcp',
      '--mcp-policy',
      'read-only',
      '--vitest',
      '--biome',
      '--knip',
      '--yes',
    ]);
    expect(parsed.dir).toBe('my-api');
    expect(parsed.runtime).toBe('node');
    expect(parsed.docker).toBe(true);
    expect(parsed.docs).toBe('scalar');
    expect(parsed.yes).toBe(true);

    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'shukoi-cli-'));
    try {
      const nodeDir = path.join(tmpRoot, 'node-app');
      await scaffoldProject({
        dir: nodeDir,
        runtime: 'node',
        docker: true,
        openapi: true,
        docs: 'scalar',
        mcp: true,
        mcpPolicy: 'read-only',
        vitest: true,
        biome: true,
        knip: true,
        agents: true,
        pm: 'npm',
        install: false,
        yes: true,
      });

      expect(existsSync(path.join(nodeDir, 'src/routes.ts'))).toBe(true);
      expect(existsSync(path.join(nodeDir, 'src/index.ts'))).toBe(true);
      expect(existsSync(path.join(nodeDir, 'Dockerfile'))).toBe(true);
      expect(existsSync(path.join(nodeDir, 'biome.json'))).toBe(true);
      expect(existsSync(path.join(nodeDir, 'knip.json'))).toBe(true);
      expect(existsSync(path.join(nodeDir, 'tsconfig.build.json'))).toBe(true);
      expect(existsSync(path.join(nodeDir, '.npmrc'))).toBe(false);
      expect(existsSync(path.join(nodeDir, 'AGENTS.md'))).toBe(true);
      const rootPkg = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
      ) as {
        version: string;
      };
      const nodePkg = JSON.parse(readFileSync(path.join(nodeDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>;
        scripts: Record<string, string>;
        allowScripts?: Record<string, boolean>;
      };
      expect(nodePkg.dependencies['@shukoilab/shukoi']).toBe(`^${rootPkg.version}`);
      expect(nodePkg.allowScripts).toBeUndefined();
      expect(nodePkg.scripts.dev).toContain('--env-file-if-exists=.env');
      expect(nodePkg.scripts.build).toBe('tsc -p tsconfig.build.json');
      expect(nodePkg.scripts.start).toContain('--env-file-if-exists=.env');
      expect(nodePkg.scripts.deploy).toContain('docker build');
      const agentsMd = readFileSync(path.join(nodeDir, 'AGENTS.md'), 'utf8');
      expect(agentsMd).toContain('@shukoilab/shukoi');
      expect(agentsMd).toContain('Zod v4');
      expect(agentsMd).toContain('No Race Conditions');
      expect(agentsMd).toContain('No Memory Leaks');
      expect(agentsMd).toContain('No Zombie Processes');
      expect(existsSync(path.join(nodeDir, 'wrangler.toml'))).toBe(false);

      const cfDir = path.join(tmpRoot, 'cf-app');
      await scaffoldProject({
        dir: cfDir,
        runtime: 'cloudflare',
        docker: false,
        openapi: false,
        docs: false,
        mcp: true,
        mcpPolicy: 'opt-in',
        vitest: true,
        biome: false,
        knip: false,
        agents: false,
        pm: 'npm',
        install: false,
        yes: true,
      });
      expect(existsSync(path.join(cfDir, 'wrangler.toml'))).toBe(true);
      expect(existsSync(path.join(cfDir, 'Dockerfile'))).toBe(false);
      expect(existsSync(path.join(cfDir, '.npmrc'))).toBe(false);
      const cfPkg = JSON.parse(readFileSync(path.join(cfDir, 'package.json'), 'utf8')) as {
        allowScripts?: Record<string, boolean>;
      };
      expect(cfPkg.allowScripts).toEqual({ esbuild: false, workerd: false });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
