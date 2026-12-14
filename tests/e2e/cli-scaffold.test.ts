import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const CLI_PATH = path.join(REPO_ROOT, 'dist/cli.js');

const ALL_RUNTIMES = [
  'node',
  'bun',
  'deno',
  'cloudflare',
  'vercel',
  'aws-lambda',
  'lambda-edge',
  'netlify',
  'fastly',
  'universal',
] as const;

function resolveBin(name: string, fallback: string): string | undefined {
  try {
    return execFileSync('which', [name], { encoding: 'utf8' }).trim();
  } catch {
    return existsSync(fallback) ? fallback : undefined;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to allocate free port')));
      }
    });
  });
}

async function waitForHealthz(baseUrl: string, timeoutMs = 10_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return res;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function patchTarballDep(projectDir: string, tarballPath: string): void {
  const pkgPath = path.join(projectDir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    dependencies: Record<string, string>;
  };
  pkg.dependencies['@shukoilab/shukoi'] = `file:${tarballPath}`;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
}

describe('CLI E2E scaffold, install, verify, and live execution', () => {
  let tmpRoot = '';
  let tarballPath = '';

  beforeAll(() => {
    const baseTmp = existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
    mkdirSync(baseTmp, { recursive: true });
    tmpRoot = mkdtempSync(path.join(baseTmp, 'shukoi-e2e-'));

    execFileSync('npm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'pipe' });
    const tgzName = execFileSync('npm', ['pack', '--pack-destination', tmpRoot], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .at(-1);
    if (!tgzName) throw new Error('npm pack did not output tarball filename');
    tarballPath = path.join(tmpRoot, tgzName);
  }, 60_000);

  afterAll(() => {
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('scaffolds all 10 runtimes with exact selected vs unselected platform files and exports', () => {
    for (const runtime of ALL_RUNTIMES) {
      const dir = path.join(tmpRoot, `rt-${runtime}`);
      execFileSync(
        'node',
        [CLI_PATH, 'init', dir, '--runtime', runtime, '--docker', '--yes', '--no-install'],
        {
          stdio: 'pipe',
        },
      );

      const indexTs = readFileSync(path.join(dir, 'src/index.ts'), 'utf8');
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };

      const isSelfHosted = runtime === 'node' || runtime === 'bun' || runtime === 'deno';
      expect(existsSync(path.join(dir, 'Dockerfile'))).toBe(isSelfHosted);
      expect(existsSync(path.join(dir, '.dockerignore'))).toBe(isSelfHosted);
      expect(existsSync(path.join(dir, 'wrangler.toml'))).toBe(runtime === 'cloudflare');
      expect(existsSync(path.join(dir, '.dev.vars.example'))).toBe(runtime === 'cloudflare');
      expect(existsSync(path.join(dir, 'deno.json'))).toBe(runtime === 'deno');
      expect(existsSync(path.join(dir, 'vercel.json'))).toBe(runtime === 'vercel');
      expect(existsSync(path.join(dir, 'template.yaml'))).toBe(runtime === 'aws-lambda');
      expect(existsSync(path.join(dir, 'netlify.toml'))).toBe(runtime === 'netlify');
      expect(existsSync(path.join(dir, 'fastly.toml'))).toBe(runtime === 'fastly');

      expect(pkg.devDependencies.knip).toBe('^5.88.1');
      expect(pkg.devDependencies.typescript).toBe('^5.8.0');

      if (runtime === 'node') {
        expect(pkg.dependencies['@hono/node-server']).toBeDefined();
        expect(indexTs).toContain('serve({');
        expect(indexTs).toContain('registerGracefulShutdown(server, app)');
      } else if (runtime === 'bun') {
        expect(pkg.devDependencies['@types/bun']).toBeDefined();
        expect(indexTs).toContain('Bun.serve({');
        expect(indexTs).not.toContain('export default app');
      } else if (runtime === 'deno') {
        expect(indexTs).toContain('Deno.serve(');
      } else if (runtime === 'cloudflare' || runtime === 'universal') {
        expect(indexTs).toContain('export default { fetch: app.fetch }');
      } else if (runtime === 'vercel') {
        expect(pkg.dependencies['@hono/vercel']).toBeDefined();
        expect(indexTs).toContain('export const GET = handle(app.hono)');
      } else if (runtime === 'aws-lambda') {
        expect(pkg.dependencies['@hono/aws-lambda']).toBeDefined();
        expect(indexTs).toContain('streamHandle(app.hono)');
      } else if (runtime === 'lambda-edge') {
        expect(pkg.dependencies['@hono/lambda-edge']).toBeDefined();
        expect(indexTs).toContain('export const handler = handle(app.hono)');
      } else if (runtime === 'netlify') {
        expect(pkg.dependencies['@hono/netlify']).toBeDefined();
        expect(indexTs).toContain('export default handle(app.hono)');
      } else if (runtime === 'fastly') {
        expect(indexTs).toContain("from 'hono/service-worker'");
        expect(indexTs).toContain('fire(app.hono)');
      }
    }
  });

  it('respects unselected flags and custom feature selections cleanly', () => {
    const minDir = path.join(tmpRoot, 'opt-minimal');
    execFileSync(
      'node',
      [
        CLI_PATH,
        'init',
        minDir,
        '--runtime',
        'cloudflare',
        '--no-openapi',
        '--no-mcp',
        '--no-vitest',
        '--no-biome',
        '--no-knip',
        '--no-agents',
        '--yes',
        '--no-install',
      ],
      { stdio: 'pipe' },
    );

    expect(existsSync(path.join(minDir, 'vitest.config.ts'))).toBe(false);
    expect(existsSync(path.join(minDir, 'src/routes.test.ts'))).toBe(false);
    expect(existsSync(path.join(minDir, 'biome.json'))).toBe(false);
    expect(existsSync(path.join(minDir, 'knip.json'))).toBe(false);
    expect(existsSync(path.join(minDir, 'AGENTS.md'))).toBe(false);
    expect(readFileSync(path.join(minDir, 'wrangler.toml'), 'utf8')).not.toContain('nodejs_als');

    const minIndex = readFileSync(path.join(minDir, 'src/index.ts'), 'utf8');
    expect(minIndex).not.toContain('openApiPlugin');
    expect(minIndex).not.toContain('mcpPlugin');

    const customDir = path.join(tmpRoot, 'opt-swagger-optin');
    execFileSync(
      'node',
      [
        CLI_PATH,
        'init',
        customDir,
        '--runtime',
        'node',
        '--docs',
        'swagger',
        '--mcp-policy',
        'opt-in',
        '--no-docker',
        '--yes',
        '--no-install',
      ],
      { stdio: 'pipe' },
    );

    expect(existsSync(path.join(customDir, 'Dockerfile'))).toBe(false);
    expect(readFileSync(path.join(customDir, 'src/routes.ts'), 'utf8')).toContain(
      'expose: { mcp: true }',
    );
    const customPkg = JSON.parse(readFileSync(path.join(customDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(customPkg.dependencies['@hono/swagger-ui']).toBeDefined();
    expect(customPkg.dependencies['@scalar/hono-api-reference']).toBeUndefined();
  });

  it('installs, verifies (biome/tsc/knip/vitest), builds, and serves live endpoints on Node.js (full + minimal)', async () => {
    // 1. Full Node.js project
    const fullDir = path.join(tmpRoot, 'e2e-node-full');
    execFileSync(
      'node',
      [CLI_PATH, 'init', fullDir, '--runtime', 'node', '--yes', '--no-install'],
      {
        stdio: 'pipe',
      },
    );
    patchTarballDep(fullDir, tarballPath);
    execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: fullDir, stdio: 'pipe' });
    execFileSync('npm', ['run', 'verify'], { cwd: fullDir, stdio: 'pipe' });
    execFileSync('npm', ['run', 'build'], { cwd: fullDir, stdio: 'pipe' });

    const port1 = await getFreePort();
    const child1 = spawn('node', ['dist/index.js'], {
      cwd: fullDir,
      env: { ...process.env, PORT: String(port1), NODE_ENV: 'development' },
      stdio: 'pipe',
    });
    try {
      const base1 = `http://127.0.0.1:${port1}`;
      const hz = await waitForHealthz(base1);
      expect(hz.status).toBe(200);
      expect((await fetch(`${base1}/readyz`)).status).toBe(200);

      const hello = (await (await fetch(`${base1}/hello?name=e2e`)).json()) as {
        ok: boolean;
        data: { message: string };
      };
      expect(hello.ok).toBe(true);
      expect(hello.data.message).toBe('Hello, e2e!');
      expect((await fetch(`${base1}/openapi.json`)).status).toBe(200);
      expect((await fetch(`${base1}/docs`)).status).toBe(200);

      const mcpRes = await fetch(`${base1}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'e2e', version: '1.0.0' },
          },
        }),
      });
      expect(mcpRes.status).toBe(200);
    } finally {
      await stopChild(child1);
    }

    // 2. Minimal Node.js project (unselected OpenAPI, MCP, Biome, Knip, Docker)
    const minDir = path.join(tmpRoot, 'e2e-node-min');
    execFileSync(
      'node',
      [
        CLI_PATH,
        'init',
        minDir,
        '--runtime',
        'node',
        '--no-openapi',
        '--no-mcp',
        '--no-docker',
        '--no-biome',
        '--no-knip',
        '--no-agents',
        '--yes',
        '--no-install',
      ],
      { stdio: 'pipe' },
    );
    patchTarballDep(minDir, tarballPath);
    execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: minDir, stdio: 'pipe' });
    execFileSync('npm', ['run', 'verify'], { cwd: minDir, stdio: 'pipe' });
    execFileSync('npm', ['run', 'build'], { cwd: minDir, stdio: 'pipe' });

    const port2 = await getFreePort();
    const child2 = spawn('node', ['dist/index.js'], {
      cwd: minDir,
      env: { ...process.env, PORT: String(port2), NODE_ENV: 'development' },
      stdio: 'pipe',
    });
    try {
      const base2 = `http://127.0.0.1:${port2}`;
      await waitForHealthz(base2);
      expect((await fetch(`${base2}/hello?name=min`)).status).toBe(200);
      expect((await fetch(`${base2}/openapi.json`)).status).toBe(404);
      expect((await fetch(`${base2}/docs`)).status).toBe(404);
      expect(
        (
          await fetch(`${base2}/mcp`, {
            method: 'POST',
            headers: { 'sec-fetch-site': 'same-origin' },
          })
        ).status,
      ).toBe(404);
    } finally {
      await stopChild(child2);
    }
  }, 120_000);

  it('installs, verifies, and serves live endpoints on Bun when available', async () => {
    const bunBin = resolveBin('bun', '/home/shukoi/.bun/bin/bun');
    if (!bunBin) return;

    const bunDir = path.join(tmpRoot, 'e2e-bun');
    execFileSync('node', [CLI_PATH, 'init', bunDir, '--runtime', 'bun', '--yes', '--no-install'], {
      stdio: 'pipe',
    });
    patchTarballDep(bunDir, tarballPath);
    const bunEnv = {
      ...process.env,
      PATH: `${path.dirname(bunBin)}:${process.env.PATH ?? ''}`,
    };
    execFileSync(bunBin, ['install'], { cwd: bunDir, env: bunEnv, stdio: 'pipe' });
    execFileSync(bunBin, ['run', 'verify'], { cwd: bunDir, env: bunEnv, stdio: 'pipe' });

    const port = await getFreePort();
    const child = spawn(bunBin, ['run', 'src/index.ts'], {
      cwd: bunDir,
      env: { ...process.env, PORT: String(port), NODE_ENV: 'development' },
      stdio: 'pipe',
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const hz = await waitForHealthz(base);
      expect(hz.status).toBe(200);
      const hello = (await (await fetch(`${base}/hello?name=bun-e2e`)).json()) as {
        ok: boolean;
        data: { message: string };
      };
      expect(hello.ok).toBe(true);
      expect(hello.data.message).toBe('Hello, bun-e2e!');
    } finally {
      await stopChild(child);
    }
  }, 120_000);

  it('installs, verifies, and serves live endpoints on Deno when available', async () => {
    const denoBin = resolveBin('deno', '/home/shukoi/.deno/bin/deno');
    if (!denoBin) return;

    const denoDir = path.join(tmpRoot, 'e2e-deno');
    execFileSync(
      'node',
      [CLI_PATH, 'init', denoDir, '--runtime', 'deno', '--yes', '--no-install'],
      {
        stdio: 'pipe',
      },
    );
    patchTarballDep(denoDir, tarballPath);
    const denoJsonPath = path.join(denoDir, 'deno.json');
    const denoJson = JSON.parse(readFileSync(denoJsonPath, 'utf8')) as Record<string, unknown>;
    denoJson.nodeModulesDir = 'manual';
    writeFileSync(denoJsonPath, `${JSON.stringify(denoJson, null, 2)}\n`);
    const denoEnv = {
      ...process.env,
      PATH: `${path.dirname(denoBin)}:${process.env.PATH ?? ''}`,
    };
    execFileSync('npm', ['install', '--no-audit', '--no-fund'], {
      cwd: denoDir,
      env: denoEnv,
      stdio: 'pipe',
    });
    execFileSync('npm', ['run', 'verify'], { cwd: denoDir, env: denoEnv, stdio: 'pipe' });

    const port = await getFreePort();
    const child = spawn(
      denoBin,
      ['run', '--allow-net', '--allow-env', '--allow-read', 'src/index.ts'],
      {
        cwd: denoDir,
        env: { ...denoEnv, PORT: String(port), NODE_ENV: 'development' },
        stdio: 'pipe',
      },
    );
    try {
      const base = `http://127.0.0.1:${port}`;
      const hz = await waitForHealthz(base);
      expect(hz.status).toBe(200);
      const hello = (await (await fetch(`${base}/hello?name=deno-e2e`)).json()) as {
        ok: boolean;
        data: { message: string };
      };
      expect(hello.ok).toBe(true);
      expect(hello.data.message).toBe('Hello, deno-e2e!');
    } finally {
      await stopChild(child);
    }
  }, 120_000);

  it('installs and verifies Cloudflare Workers (workerd) and all edge/serverless runtimes', () => {
    const cloudEdgeRuntimes = [
      'cloudflare',
      'vercel',
      'aws-lambda',
      'lambda-edge',
      'netlify',
      'fastly',
      'universal',
    ] as const;

    for (const runtime of cloudEdgeRuntimes) {
      const dir = path.join(tmpRoot, `e2e-${runtime}`);
      execFileSync('node', [CLI_PATH, 'init', dir, '--runtime', runtime, '--yes', '--no-install'], {
        stdio: 'pipe',
      });
      patchTarballDep(dir, tarballPath);
      execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe' });
      execFileSync('npm', ['run', 'verify'], { cwd: dir, stdio: 'pipe' });
    }
  }, 240_000);
});
