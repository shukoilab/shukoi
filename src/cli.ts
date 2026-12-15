#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as p from '@clack/prompts';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { readonly version: string };

export type RuntimeTarget =
  | 'node'
  | 'bun'
  | 'deno'
  | 'cloudflare'
  | 'vercel'
  | 'aws-lambda'
  | 'lambda-edge'
  | 'netlify'
  | 'fastly'
  | 'universal';

export type PackageManager = 'npm' | 'pnpm' | 'bun' | 'yarn' | 'deno';
export type DocsUi = 'scalar' | 'swagger';
export type McpPolicy = 'read-only' | 'opt-in' | 'all';

export interface ScaffoldOptions {
  readonly dir: string;
  readonly runtime: RuntimeTarget;
  readonly docker: boolean;
  readonly openapi: boolean;
  readonly docs: DocsUi | false;
  readonly mcp: boolean;
  readonly mcpPolicy: McpPolicy;
  readonly vitest: boolean;
  readonly biome: boolean;
  readonly knip: boolean;
  readonly agents: boolean;
  readonly pm: PackageManager;
  readonly install: boolean;
  readonly yes: boolean;
}

const VALID_RUNTIMES: readonly RuntimeTarget[] = [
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
];

const VALID_PMS: readonly PackageManager[] = ['npm', 'pnpm', 'bun', 'yarn', 'deno'];

export function detectPackageManager(
  userAgent = process.env.npm_config_user_agent ?? '',
): PackageManager {
  if (userAgent.startsWith('bun/')) return 'bun';
  if (userAgent.startsWith('pnpm/')) return 'pnpm';
  if (userAgent.startsWith('yarn/')) return 'yarn';
  if (userAgent.startsWith('deno/')) return 'deno';
  return 'npm';
}

export function parseCliArgs(
  argv: readonly string[],
): Partial<ScaffoldOptions> & { help?: boolean } {
  const result: { -readonly [K in keyof ScaffoldOptions]?: ScaffoldOptions[K] } & {
    help?: boolean;
  } = {};
  const args = [...argv];
  let i = 0;

  // Skip optional 'init' subcommand
  if (args[0] === 'init') {
    i = 1;
  }

  while (i < args.length) {
    const arg = args[i];
    if (!arg) {
      i += 1;
      continue;
    }

    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--yes' || arg === '-y') {
      result.yes = true;
    } else if (arg === '--docker') {
      result.docker = true;
    } else if (arg === '--no-docker') {
      result.docker = false;
    } else if (arg === '--openapi') {
      result.openapi = true;
    } else if (arg === '--no-openapi') {
      result.openapi = false;
    } else if (arg === '--no-docs') {
      result.docs = false;
    } else if (arg === '--docs') {
      const next = args[i + 1];
      if (next === 'scalar' || next === 'swagger') {
        result.docs = next;
        i += 1;
      } else {
        result.docs = 'scalar';
      }
      result.openapi = true;
    } else if (arg === '--mcp') {
      result.mcp = true;
    } else if (arg === '--no-mcp') {
      result.mcp = false;
    } else if (arg === '--mcp-policy') {
      const next = args[i + 1];
      if (next === 'read-only' || next === 'opt-in' || next === 'all') {
        result.mcpPolicy = next;
        i += 1;
      }
    } else if (arg === '--vitest') {
      result.vitest = true;
    } else if (arg === '--no-vitest') {
      result.vitest = false;
    } else if (arg === '--biome') {
      result.biome = true;
    } else if (arg === '--no-biome') {
      result.biome = false;
    } else if (arg === '--knip') {
      result.knip = true;
    } else if (arg === '--no-knip') {
      result.knip = false;
    } else if (arg === '--agents') {
      result.agents = true;
    } else if (arg === '--no-agents') {
      result.agents = false;
    } else if (arg === '--install') {
      result.install = true;
    } else if (arg === '--no-install') {
      result.install = false;
    } else if (arg === '--runtime') {
      const next = args[i + 1] as RuntimeTarget | undefined;
      if (next && VALID_RUNTIMES.includes(next)) {
        result.runtime = next;
        i += 1;
      }
    } else if (arg === '--pm') {
      const next = args[i + 1] as PackageManager | undefined;
      if (next && VALID_PMS.includes(next)) {
        result.pm = next;
        i += 1;
      }
    } else if (!arg.startsWith('-') && result.dir === undefined) {
      result.dir = arg;
    }
    i += 1;
  }

  return result;
}

function renderRoutesTs(options: ScaffoldOptions): string {
  const mcpExpose =
    options.mcp && options.mcpPolicy === 'opt-in' ? ',\n  expose: { mcp: true }' : '';
  return `import { defineEndpoint, respond } from '@shukoilab/shukoi';
import { z } from 'zod';

export const getHelloEndpoint = defineEndpoint({
  id: 'getHello',
  method: 'get',
  path: '/hello',
  summary: 'Greet caller',
  tags: ['General'],
  input: {
    query: z.object({
      name: z.string().min(1).default('world'),
    }),
  },
  output: z.object({
    message: z.string(),
  })${mcpExpose},
  handler: ({ query }) => {
    return respond.ok({
      message: \`Hello, \${query.name}!\`,
    });
  },
});
`;
}

function renderIndexTs(options: ScaffoldOptions): string {
  const shukoiImports = ['createApp'];
  if (options.runtime === 'node' || options.runtime === 'bun' || options.runtime === 'deno') {
    shukoiImports.push('registerGracefulShutdown');
  }

  const imports: string[] = [];
  if (options.runtime === 'node') {
    imports.push("import { serve } from '@hono/node-server';");
  } else if (options.runtime === 'vercel') {
    imports.push("import { handle } from '@hono/vercel';");
  } else if (options.runtime === 'aws-lambda') {
    imports.push("import { streamHandle } from '@hono/aws-lambda';");
  } else if (options.runtime === 'lambda-edge') {
    imports.push("import { handle } from '@hono/lambda-edge';");
  } else if (options.runtime === 'netlify') {
    imports.push("import { handle } from '@hono/netlify';");
  }

  imports.push(`import { ${shukoiImports.join(', ')} } from '@shukoilab/shukoi';`);
  if (options.mcp) {
    imports.push("import { mcpPlugin } from '@shukoilab/shukoi/mcp';");
  }
  if (options.openapi) {
    imports.push("import { openApiPlugin } from '@shukoilab/shukoi/openapi';");
  }
  if (options.runtime === 'fastly') {
    imports.push("import { fire } from 'hono/service-worker';");
  }
  imports.push("import { z } from 'zod';");
  imports.push("import { getHelloEndpoint } from './routes.ts';");

  const projectName = path.basename(path.resolve(options.dir));
  const openapiBlock = options.openapi
    ? `  openapi: {
    enabled: true,
    specPath: '/openapi.json',
    version: '3.1.0',
  },`
    : '';
  const docsBlock =
    options.openapi && options.docs !== false
      ? `  docs: {
    enabled: true,
    path: '/docs',
    ui: '${options.docs}',
    // Starter template keeps docs public; add docs.middleware before exposing private APIs
    unsafeAllowPublicInProd: true,
  },`
      : '';
  const mcpBlock = options.mcp
    ? `  mcp: {
    enabled: true,
    path: '/mcp',
    mode: 'stateless',
    policy: '${options.mcpPolicy}',${
      options.mcpPolicy === 'all'
        ? "\n    // Starter template keeps MCP 'all' open; add mcp.middleware before production deploy\n    unsafeAllowUnauthenticatedAllInProd: true,"
        : ''
    }
  },`
    : '';

  const pluginsChain = [
    options.openapi ? '  .usePlugin(openApiPlugin())' : '',
    options.mcp ? '  .usePlugin(mcpPlugin())' : '',
  ]
    .filter(Boolean)
    .join('\n');

  const isServerRuntime =
    options.runtime === 'node' || options.runtime === 'bun' || options.runtime === 'deno';
  const envParseLine = isServerRuntime
    ? `\nconst env = envSchema.parse(${options.runtime === 'deno' ? "typeof Deno !== 'undefined' ? Deno.env.toObject() : process.env" : 'process.env'});`
    : '';
  const opsBlock = isServerRuntime
    ? `  ops: {
    server: {
      port: env.PORT,
    },
  },`
    : '';

  let runtimeExport = 'export default { fetch: app.fetch };';
  if (options.runtime === 'node') {
    runtimeExport = `if (app.config.environment.mode !== 'test') {
  const server = serve({
    fetch: app.fetch,
    hostname: app.config.ops.server.host,
    port: app.config.ops.server.port,
  });
  registerGracefulShutdown(server, app);
}

export default app;`;
  } else if (options.runtime === 'bun') {
    runtimeExport = `if (app.config.environment.mode !== 'test') {
  const server = Bun.serve({
    hostname: app.config.ops.server.host,
    port: app.config.ops.server.port,
    ...(app.config.security.bodyLimit === false
      ? {}
      : { maxRequestBodySize: app.config.security.bodyLimit }),
    fetch: app.fetch,
  });
  registerGracefulShutdown(server, app);
}`;
  } else if (options.runtime === 'deno') {
    runtimeExport = `if (typeof Deno !== 'undefined' && app.config.environment.mode !== 'test') {
  const ac = new AbortController();
  const server = Deno.serve(
    {
      hostname: app.config.ops.server.host,
      port: app.config.ops.server.port,
      signal: ac.signal,
    },
    app.fetch,
  );
  registerGracefulShutdown(server, app, { abortController: ac });
}`;
  } else if (options.runtime === 'vercel') {
    runtimeExport = `export const GET = handle(app.hono);
export const POST = handle(app.hono);
export const PUT = handle(app.hono);
export const PATCH = handle(app.hono);
export const DELETE = handle(app.hono);
export const OPTIONS = handle(app.hono);`;
  } else if (options.runtime === 'aws-lambda') {
    runtimeExport =
      "export const handler = app.config.environment.mode !== 'test' ? streamHandle(app.hono) : undefined;";
  } else if (options.runtime === 'lambda-edge') {
    runtimeExport = 'export const handler = handle(app.hono);';
  } else if (options.runtime === 'netlify') {
    runtimeExport = 'export default handle(app.hono);';
  } else if (options.runtime === 'fastly') {
    runtimeExport = `if (app.config.environment.mode !== 'test') {
  fire(app.hono);
}`;
  }

  return `${imports.join('\n')}

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
});${envParseLine}

const builder = createApp({
  meta: {
    title: '${projectName}',
    version: '0.1.0',
  },
  environment: {
    envSchema,
  },
${[opsBlock, openapiBlock, docsBlock, mcpBlock].filter(Boolean).join('\n')}
})
  .register(getHelloEndpoint)${pluginsChain ? `\n${pluginsChain}` : ''};

export const app = await builder.build();

${runtimeExport}
`;
}

function renderRoutesTestTs(options: ScaffoldOptions): string {
  const extraTests: string[] = [];
  if (options.openapi) {
    extraTests.push(`
  it('serves memoized OpenAPI 3.1 spec with ETag', async () => {
    const res = await app.request('/openapi.json');
    expect(res.status).toBe(200);
    const etag = res.headers.get('etag');
    expect(etag).toBeTruthy();

    const cached = await app.request('/openapi.json', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(cached.status).toBe(304);
  });`);
  }
  if (options.mcp) {
    extraTests.push(`
  it('handles stateless MCP initialize without crashing on second request', async () => {
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const r1 = await app.request('/mcp', { method: 'POST', headers, body: initBody });
    expect(r1.status).toBe(200);
    const r2 = await app.request('/mcp', { method: 'POST', headers, body: initBody });
    expect(r2.status).toBe(200);
  });`);
  }

  return `import { describe, expect, it } from 'vitest';
import { app } from './index.ts';

describe('API routes', () => {
  it('returns standardized envelope on /hello', async () => {
    const res = await app.request('/hello?name=shukoi');
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; data: { message: string } };
    expect(json.ok).toBe(true);
    expect(json.data.message).toBe('Hello, shukoi!');
  });

  it('serves /healthz liveness probe', async () => {
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
  });${extraTests.join('\n')}
});
`;
}

const TSC_BUILD_RUNTIMES: ReadonlySet<RuntimeTarget> = new Set([
  'node',
  'vercel',
  'aws-lambda',
  'lambda-edge',
  'netlify',
  'universal',
]);

function getKnipIgnoredBinaries(options: ScaffoldOptions): string[] {
  const binaries: string[] = [];
  if (options.runtime === 'bun') binaries.push('bun');
  else if (options.runtime === 'deno') binaries.push('deno');
  else if (options.runtime === 'vercel') binaries.push('vercel');
  else if (options.runtime === 'aws-lambda') binaries.push('sam');
  else if (options.runtime === 'netlify') binaries.push('netlify');
  else if (options.runtime === 'fastly') binaries.push('fastly');
  else if (options.runtime === 'universal') {
    if (options.pm === 'bun') binaries.push('bun');
    else if (options.pm === 'deno') binaries.push('deno');
  }
  if (
    options.docker &&
    (options.runtime === 'node' || options.runtime === 'bun' || options.runtime === 'deno')
  ) {
    binaries.push('docker');
  }
  return binaries;
}

function renderPackageJson(options: ScaffoldOptions): string {
  const projectName = path.basename(path.resolve(options.dir));
  const deps: Record<string, string> = {
    '@shukoilab/shukoi': `^${pkg.version}`,
    hono: '^4.13.9 || ^5.0.0',
    zod: '^4.6.0',
  };
  const devDeps: Record<string, string> = {
    typescript: options.knip ? '^5.8.0' : '^5.8.0 || ^7.0.0',
  };
  const scripts: Record<string, string> = {
    typecheck: options.runtime === 'deno' ? 'deno check src/index.ts' : 'tsc --noEmit',
  };
  const dockerDeployCmd = `docker build -t ${projectName} .`;

  if (options.runtime === 'node') {
    deps['@hono/node-server'] = '^2.1.0';
    devDeps['@types/node'] = '^24.0.0 || ^26.0.0';
    scripts.dev = 'node --watch --env-file-if-exists=.env src/index.ts';
    scripts.build = 'tsc -p tsconfig.build.json';
    scripts.start = 'node --env-file-if-exists=.env dist/index.js';
    scripts.deploy = options.docker ? dockerDeployCmd : 'npm run verify && npm run build';
  } else if (options.runtime === 'bun') {
    devDeps['@types/bun'] = 'latest';
    scripts.dev = 'bun --hot src/index.ts';
    scripts.build = 'bun build src/index.ts --outdir dist --target bun';
    scripts.start = 'bun run src/index.ts';
    scripts.deploy = options.docker ? dockerDeployCmd : 'npm run verify && npm run build';
  } else if (options.runtime === 'deno') {
    scripts.dev =
      'deno run --watch --env-file=.env --allow-net --allow-env --allow-read src/index.ts';
    scripts.build = 'deno bundle --outdir dist --platform deno src/index.ts';
    scripts.start = 'deno run --allow-net --allow-env --allow-read src/index.ts';
    scripts.deploy = options.docker ? dockerDeployCmd : 'deno deploy';
  } else if (options.runtime === 'cloudflare') {
    devDeps.wrangler = '^4.173.1';
    scripts.dev = 'wrangler dev';
    scripts.build = 'wrangler deploy --dry-run --outdir dist';
    scripts.start = 'wrangler dev --local';
    scripts.deploy = 'wrangler deploy';
  } else if (options.runtime === 'vercel') {
    deps['@hono/vercel'] = '^1.0.0';
    scripts.dev = 'vercel dev';
    scripts.build = 'tsc -p tsconfig.build.json';
    scripts.start = 'vercel dev --listen 3000';
    scripts.deploy = 'vercel --prod';
  } else if (options.runtime === 'aws-lambda') {
    deps['@hono/aws-lambda'] = '^1.0.0';
    scripts.dev = 'sam local start-api';
    scripts.build = 'tsc -p tsconfig.build.json';
    scripts.start = 'sam local start-api --port 3000';
    scripts.deploy = 'npm run build && sam deploy --guided';
  } else if (options.runtime === 'lambda-edge') {
    deps['@hono/lambda-edge'] = '^1.0.0';
    scripts.dev = 'tsc -p tsconfig.build.json --watch';
    scripts.build = 'tsc -p tsconfig.build.json';
    scripts.start =
      "node --env-file-if-exists=.env -e \"import('./dist/index.js').then((m) => console.log('Lambda@Edge handler ready:', typeof m.handler))\"";
    scripts.deploy = 'npm run verify && npm run build';
  } else if (options.runtime === 'netlify') {
    deps['@hono/netlify'] = '^1.0.0';
    scripts.dev = 'netlify dev';
    scripts.build = 'tsc -p tsconfig.build.json';
    scripts.start = 'netlify dev';
    scripts.deploy = 'netlify deploy --prod';
  } else if (options.runtime === 'fastly') {
    scripts.dev = 'fastly compute serve';
    scripts.build = 'fastly compute build';
    scripts.start = 'fastly compute serve';
    scripts.deploy = 'fastly compute publish';
  } else if (options.runtime === 'universal') {
    scripts.dev =
      options.pm === 'bun'
        ? 'bun --hot src/index.ts'
        : options.pm === 'deno'
          ? 'deno serve --watch --allow-net --allow-env --port 3000 src/index.ts'
          : 'tsc -p tsconfig.build.json --watch';
    scripts.build = 'tsc -p tsconfig.build.json';
    scripts.start =
      options.pm === 'bun'
        ? 'bun run src/index.ts'
        : options.pm === 'deno'
          ? 'deno serve --allow-net --allow-env --port 3000 src/index.ts'
          : 'node --env-file-if-exists=.env dist/index.js';
    scripts.deploy = 'npm run verify && npm run build';
  }

  if (options.openapi) {
    deps['@hono/zod-openapi'] = '^1.6.4';
    if (options.docs === 'scalar') {
      deps['@scalar/hono-api-reference'] = '^0.12.30';
    } else if (options.docs === 'swagger') {
      deps['@hono/swagger-ui'] = '^0.6.3';
    }
  }

  if (options.mcp) {
    deps['@hono/mcp'] = '^0.4.0';
    deps['@modelcontextprotocol/server'] = '^2.4.0';
  }

  if (options.vitest) {
    devDeps.vitest = '^5.1.0';
    if (options.runtime === 'cloudflare') {
      devDeps['@cloudflare/vitest-plugin'] = '^1.10.3';
    }
    scripts.test = 'vitest run';
  }
  if (options.biome) {
    devDeps['@biomejs/biome'] = '^2.6.0';
    scripts.lint = 'biome lint .';
    scripts.check = 'biome check --write .';
    scripts['ci:check'] = 'biome ci .';
  }
  if (options.knip) {
    devDeps.knip = '^5.88.1';
    scripts.unused = 'knip';
  }

  const verifyParts: string[] = [];
  if (options.biome) verifyParts.push('npm run ci:check');
  verifyParts.push('npm run typecheck');
  if (options.knip) verifyParts.push('npm run unused');
  if (options.vitest) verifyParts.push('npm test');
  scripts.verify = verifyParts.join(' && ');

  return `${JSON.stringify(
    {
      name: projectName,
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts,
      dependencies: deps,
      devDependencies: devDeps,
      ...(options.runtime === 'cloudflare'
        ? {
            allowScripts: {
              esbuild: false,
              workerd: false,
            },
          }
        : {}),
    },
    null,
    2,
  )}\n`;
}

function renderDockerfile(options: ScaffoldOptions): string {
  if (options.runtime === 'bun') {
    return `FROM oven/bun:1-slim AS base
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production
COPY . .
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD bun -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "run", "src/index.ts"]
`;
  }
  if (options.runtime === 'deno') {
    return `FROM denoland/deno:2.1.0
WORKDIR /app
COPY . .
RUN deno cache src/index.ts
USER deno
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD deno eval "const r = await fetch('http://127.0.0.1:3000/healthz'); Deno.exit(r.ok ? 0 : 1);"
CMD ["run", "--allow-net", "--allow-env", "src/index.ts"]
`;
  }
  return `FROM node:26-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:26-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
`;
}

function buildTemplateFiles(options: ScaffoldOptions): Map<string, string> {
  const files = new Map<string, string>();
  const projectName = path.basename(path.resolve(options.dir));

  files.set('src/routes.ts', renderRoutesTs(options));
  files.set('src/index.ts', renderIndexTs(options));
  files.set('package.json', renderPackageJson(options));
  files.set(
    '.env.example',
    `NODE_ENV=development
HOST=0.0.0.0
PORT=3000
LOG_LEVEL=info
`,
  );
  const runtimeTypes =
    options.runtime === 'node' ? ['node'] : options.runtime === 'bun' ? ['bun'] : undefined;
  files.set(
    'tsconfig.json',
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          rootDir: 'src',
          ...(runtimeTypes ? { types: runtimeTypes } : {}),
          allowImportingTsExtensions: true,
          rewriteRelativeImportExtensions: true,
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    )}\n`,
  );

  if (TSC_BUILD_RUNTIMES.has(options.runtime)) {
    files.set(
      'tsconfig.build.json',
      `${JSON.stringify(
        {
          extends: './tsconfig.json',
          compilerOptions: {
            noEmit: false,
            outDir: 'dist',
          },
          exclude: ['src/**/*.test.ts'],
        },
        null,
        2,
      )}\n`,
    );
  }

  if (options.vitest) {
    files.set('src/routes.test.ts', renderRoutesTestTs(options));
    if (options.runtime === 'cloudflare') {
      files.set(
        'vitest.config.ts',
        `import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.toml' } })],
});
`,
      );
    } else {
      files.set(
        'vitest.config.ts',
        `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { environment: 'node', exclude: ['dist/**', 'node_modules/**'] },
});
`,
      );
    }
  }

  if (options.biome) {
    files.set(
      'biome.json',
      `${JSON.stringify(
        {
          $schema: './node_modules/@biomejs/biome/configuration_schema.json',
          files: { includes: ['**', '!dist', '!coverage', '!template.yaml'] },
          formatter: { enabled: true, indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
          javascript: { formatter: { quoteStyle: 'single' } },
          json: { formatter: { expand: 'always' } },
          linter: { enabled: true, rules: { recommended: true } },
          assist: { enabled: true, actions: { source: { organizeImports: 'on' } } },
        },
        null,
        2,
      )}\n`,
    );
  }

  if (options.knip) {
    const ignoredBinaries = getKnipIgnoredBinaries(options);
    files.set(
      'knip.json',
      `${JSON.stringify(
        {
          $schema: 'https://unpkg.com/knip@5/schema.json',
          ...(options.runtime === 'cloudflare' && options.vitest
            ? { entry: ['src/index.ts', 'src/**/*.test.ts'] }
            : {}),
          project: ['src/**/*.ts'],
          ignoreDependencies: ['hono'],
          ...(ignoredBinaries.length > 0 ? { ignoreBinaries: ignoredBinaries } : {}),
        },
        null,
        2,
      )}\n`,
    );
  }

  if (
    options.docker &&
    (options.runtime === 'node' || options.runtime === 'bun' || options.runtime === 'deno')
  ) {
    files.set('Dockerfile', renderDockerfile(options));
    files.set('.dockerignore', 'node_modules\n.git\ndist\ncoverage\n*.test.ts\n');
  }

  if (options.agents) {
    files.set('AGENTS.md', renderAgentsMd(projectName, options));
  }

  // Runtime-specific platform config (ONLY for selected runtime)
  if (options.runtime === 'cloudflare') {
    const compatFlags = options.mcp ? '\ncompatibility_flags = ["nodejs_als"]' : '';
    files.set(
      'wrangler.toml',
      `name = "${projectName}"
main = "src/index.ts"
compatibility_date = "2026-12-01"${compatFlags}
`,
    );
    files.set('.dev.vars.example', 'PORT=3000\n');
  } else if (options.runtime === 'vercel') {
    files.set(
      'vercel.json',
      `${JSON.stringify({ rewrites: [{ source: '/(.*)', destination: '/api/index' }] }, null, 2)}\n`,
    );
  } else if (options.runtime === 'aws-lambda') {
    files.set(
      'template.yaml',
      `AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Resources:
  ApiFunction:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: dist/
      Handler: index.handler
      Runtime: nodejs24.x
      FunctionUrlConfig:
        AuthType: NONE
        InvokeMode: RESPONSE_STREAM
`,
    );
  } else if (options.runtime === 'netlify') {
    files.set(
      'netlify.toml',
      `[[edge_functions]]
path = "/*"
function = "index"
`,
    );
  } else if (options.runtime === 'fastly') {
    files.set(
      'fastly.toml',
      `manifest_version = 3
name = "${projectName}"
language = "javascript"
`,
    );
  } else if (options.runtime === 'deno') {
    files.set(
      'deno.json',
      `${JSON.stringify(
        {
          nodeModulesDir: options.pm === 'deno' ? 'auto' : 'manual',
          tasks: {
            dev: 'deno run --watch --env-file=.env --allow-net --allow-env --allow-read src/index.ts',
            build: 'deno bundle --outdir dist --platform deno src/index.ts',
            start: 'deno run --allow-net --allow-env --allow-read src/index.ts',
            deploy: options.docker ? `docker build -t ${projectName} .` : 'deno deploy',
          },
        },
        null,
        2,
      )}\n`,
    );
  }

  return files;
}

function renderAgentsMd(projectName: string, options: ScaffoldOptions): string {
  const plugins = [
    options.openapi ? '`@shukoilab/shukoi/openapi` (`@hono/zod-openapi`)' : null,
    options.mcp ? '`@shukoilab/shukoi/mcp` (`@hono/mcp`)' : null,
  ]
    .filter((v): v is string => v !== null)
    .join(', ');
  const verifyCmd = options.pm === 'npm' ? 'npm run verify' : `${options.pm} run verify`;

  return `# ${projectName} — AGENTS.md

Authoritative engineering guide for AI coding agents working in \`${projectName}\`.

## 1. Framework & Dependency Standards

- **Core**: \`@shukoilab/shukoi\` built on **Hono** (Web Standards \`Request\`/\`Response\`) and **Zod v4** (\`zod\`).${plugins ? `\n- **Plugins**: ${plugins}.` : ''}
- **Target Runtime**: \`${options.runtime}\` — keep handlers Web-Standard and runtime-portable; avoid Node-only APIs in shared route/business logic.
- **Contracts**: Define every endpoint with \`defineEndpoint({ input, output, handler })\` using Zod v4 schemas and return typed envelopes via \`respond.*\`.
- **Zero Extra Dependencies**: Reuse \`@shukoilab/shukoi\`, Hono, Zod v4, and platform primitives before adding new packages.

## 2. Mandatory Engineering Invariants

1. **Complete Business Logic**: Cover all scenarios (happy path, secondary variants, null/empty/boundary values, malformed input, concurrency/idempotency, and downstream timeouts/failures). Never write happy-path-only code or swallow errors.
2. **Zero Guesswork & Zero Hardcoding**: Verify installed library types before coding. Externalize all secrets, URLs, timeouts, limits, and feature flags into validated config/env schemas.
3. **Zero Outdated or Unused Code**: Keep zero dead exports, unused dependencies, or debug leftovers.
4. **Enterprise Security**: Enforce AuthN/AuthZ on boundaries, strict Zod v4 validation, secure headers, rate/body limits, and zero PII/secret/stack-trace leaks in logs or responses.
5. **Ultra-Fast Performance & Runtime Safety**:
   - **No Race Conditions**: Keep shared state race-free and lifecycle operations idempotent.
   - **No Memory Leaks**: Bound caches/buffers and deterministically clean up timers, listeners, and streams on both success and error paths.
   - **No Zombie Processes**: Propagate \`AbortSignal\`/timeouts, call \`.unref?.()\` on background timers, and drain servers cleanly via \`registerGracefulShutdown()\`.
6. **Maintainable & Modular**: Keep functions small, cohesive, and well-typed with accurate JSDoc contracts on public APIs.

## 3. Verification Gatekeeper

Run \`${verifyCmd}\` before completing any task; all lint, typecheck, dead-code, and test checks must exit \`0\`.
`;
}

/**
 * Atomically scaffolds a `shukoi` project with deterministic rollback on failure or cancellation.
 *
 * @purpose Prevents half-written broken directories if scaffolding fails or is aborted mid-write.
 */
export async function scaffoldProject(options: ScaffoldOptions): Promise<readonly string[]> {
  const targetDir = path.resolve(options.dir);
  const rootExisted = existsSync(targetDir);
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];

  const rollback = async (): Promise<void> => {
    for (const file of createdFiles.reverse()) {
      await rm(file, { force: true }).catch(() => undefined);
    }
    for (const dir of createdDirs.reverse()) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!rootExisted) {
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  try {
    if (!rootExisted) {
      await mkdir(targetDir, { recursive: true });
      createdDirs.push(targetDir);
    }

    const files = buildTemplateFiles(options);
    for (const [relPath, content] of files) {
      const fullPath = path.join(targetDir, relPath);
      const parentDir = path.dirname(fullPath);
      if (!existsSync(parentDir)) {
        await mkdir(parentDir, { recursive: true });
        createdDirs.push(parentDir);
      }
      await writeFile(fullPath, content, 'utf8');
      createdFiles.push(fullPath);
    }

    return createdFiles;
  } catch (err) {
    await rollback();
    throw err;
  }
}

async function runManagedInstall(
  pm: PackageManager,
  cwd: string,
  signal: AbortSignal,
): Promise<void> {
  if (pm === 'deno') return;
  const cmd = pm;
  const args = ['install'];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });

    const onAbort = (): void => {
      if (child.pid !== undefined) {
        try {
          if (process.platform !== 'win32') {
            process.kill(-child.pid, 'SIGTERM');
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          // Process already exited
        }
      }
      reject(new Error('Installation aborted'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('exit', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else reject(new Error(`${pm} install exited with code ${code}`));
    });
  });
}

async function runCli(argv: readonly string[]): Promise<void> {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    console.log(`Usage: shukoi init [dir] [options]

Options:
  --runtime <node|bun|deno|cloudflare|vercel|aws-lambda|lambda-edge|netlify|fastly|universal>
  --docker / --no-docker
  --openapi / --no-openapi
  --docs <scalar|swagger> / --no-docs
  --mcp / --no-mcp
  --mcp-policy <read-only|opt-in|all>
  --vitest / --no-vitest
  --biome / --no-biome
  --knip / --no-knip
  --agents / --no-agents
  --pm <npm|pnpm|bun|yarn|deno>
  --install / --no-install
  --yes, -y`);
    return;
  }

  const defaultPm = parsed.pm ?? detectPackageManager();

  if (parsed.yes) {
    const options: ScaffoldOptions = {
      dir: parsed.dir ?? 'my-shukoi-api',
      runtime: parsed.runtime ?? 'node',
      docker: parsed.docker ?? false,
      openapi: parsed.openapi ?? true,
      docs: parsed.docs ?? (parsed.openapi === false ? false : 'scalar'),
      mcp: parsed.mcp ?? true,
      mcpPolicy: parsed.mcpPolicy ?? 'read-only',
      vitest: parsed.vitest ?? true,
      biome: parsed.biome ?? true,
      knip: parsed.knip ?? true,
      agents: parsed.agents ?? true,
      pm: defaultPm,
      install: parsed.install ?? false,
      yes: true,
    };
    await scaffoldProject(options);
    if (options.install) {
      const ac = new AbortController();
      await runManagedInstall(options.pm, path.resolve(options.dir), ac.signal);
    }
    return;
  }

  p.intro('shukoi — Create Multi-Runtime & Self-Hosted API');

  const dirInput =
    parsed.dir ??
    (await p.text({
      message: 'Project directory:',
      placeholder: 'my-api',
      defaultValue: 'my-api',
      validate: (val) =>
        !val || val.trim().length === 0 ? 'Directory name is required' : undefined,
    }));

  if (p.isCancel(dirInput)) {
    p.cancel('Scaffolding cancelled.');
    process.exit(0);
  }

  const targetDir = path.resolve(dirInput);
  if (existsSync(targetDir)) {
    const entries = await readdir(targetDir);
    if (entries.length > 0) {
      const overwrite = await p.confirm({
        message: `Directory "${dirInput}" is not empty. Continue?`,
        initialValue: false,
      });
      if (p.isCancel(overwrite) || !overwrite) {
        p.cancel('Scaffolding cancelled.');
        process.exit(0);
      }
    }
  }

  const runtimeInput =
    parsed.runtime ??
    (await p.select({
      message: 'Target runtime:',
      options: [
        { value: 'node', label: 'Node.js (Standalone / Self-Hosted)' },
        { value: 'bun', label: 'Bun (Standalone / Self-Hosted)' },
        { value: 'deno', label: 'Deno (Standalone / Self-Hosted)' },
        { value: 'cloudflare', label: 'Cloudflare Workers (Edge)' },
        { value: 'vercel', label: 'Vercel (Functions / Edge)' },
        { value: 'aws-lambda', label: 'AWS Lambda (Streaming)' },
        { value: 'lambda-edge', label: 'AWS Lambda@Edge' },
        { value: 'netlify', label: 'Netlify (Edge / Functions)' },
        { value: 'fastly', label: 'Fastly Compute (Wasm Edge)' },
        { value: 'universal', label: 'Universal / WinterTC' },
      ],
    }));

  if (p.isCancel(runtimeInput)) {
    p.cancel('Scaffolding cancelled.');
    process.exit(0);
  }

  let docker = parsed.docker ?? false;
  if (
    parsed.docker === undefined &&
    (runtimeInput === 'node' || runtimeInput === 'bun' || runtimeInput === 'deno')
  ) {
    const dockerConfirm = await p.confirm({
      message: 'Generate production Dockerfile + .dockerignore?',
      initialValue: true,
    });
    if (p.isCancel(dockerConfirm)) {
      p.cancel('Scaffolding cancelled.');
      process.exit(0);
    }
    docker = dockerConfirm;
  }

  const addons = await p.multiselect({
    message: 'Protocol add-ons:',
    options: [
      { value: 'openapi', label: 'OpenAPI 3.1 Specification (/openapi.json)' },
      { value: 'docs', label: 'Interactive API Docs UI (/docs)' },
      { value: 'mcp', label: 'MCP Server (@hono/mcp) (/mcp)' },
    ],
    initialValues: ['openapi', 'docs', 'mcp'],
    required: false,
  });

  if (p.isCancel(addons)) {
    p.cancel('Scaffolding cancelled.');
    process.exit(0);
  }

  const hasDocs = addons.includes('docs');
  const hasOpenApi = addons.includes('openapi') || hasDocs;
  const hasMcp = addons.includes('mcp');

  let docsUi: DocsUi | false = false;
  if (hasDocs) {
    const uiInput = await p.select({
      message: 'Docs UI provider:',
      options: [
        { value: 'scalar', label: 'Scalar API Reference (Default)' },
        { value: 'swagger', label: 'Swagger UI' },
      ],
    });
    if (p.isCancel(uiInput)) {
      p.cancel('Scaffolding cancelled.');
      process.exit(0);
    }
    docsUi = uiInput;
  }

  let mcpPolicy: McpPolicy = 'read-only';
  if (hasMcp) {
    const policyInput = await p.select({
      message: 'MCP exposure policy:',
      options: [
        { value: 'read-only', label: 'Read-Only (GET only, default)' },
        { value: 'opt-in', label: 'Opt-In (expose.mcp: true)' },
        { value: 'all', label: 'All Endpoints' },
      ],
    });
    if (p.isCancel(policyInput)) {
      p.cancel('Scaffolding cancelled.');
      process.exit(0);
    }
    mcpPolicy = policyInput;
  }

  const quality = await p.multiselect({
    message: 'Code quality & dead-code tooling:',
    options: [
      { value: 'vitest', label: 'Unit & Type Testing (Vitest 5)' },
      { value: 'biome', label: 'Linting & Formatting (Biome 2)' },
      { value: 'knip', label: 'Dead-Code Analysis (Knip 6)' },
      { value: 'agents', label: 'Agent Guide (AGENTS.md)' },
    ],
    initialValues: ['vitest', 'biome', 'knip', 'agents'],
    required: false,
  });

  if (p.isCancel(quality)) {
    p.cancel('Scaffolding cancelled.');
    process.exit(0);
  }

  const options: ScaffoldOptions = {
    dir: dirInput,
    runtime: runtimeInput,
    docker,
    openapi: parsed.openapi ?? hasOpenApi,
    docs: parsed.docs ?? docsUi,
    mcp: parsed.mcp ?? hasMcp,
    mcpPolicy: parsed.mcpPolicy ?? mcpPolicy,
    vitest: parsed.vitest ?? quality.includes('vitest'),
    biome: parsed.biome ?? quality.includes('biome'),
    knip: parsed.knip ?? quality.includes('knip'),
    agents: parsed.agents ?? quality.includes('agents'),
    pm: defaultPm,
    install: parsed.install ?? false,
    yes: false,
  };

  const s = p.spinner();
  s.start('Scaffolding project files...');
  await scaffoldProject(options);
  s.stop('Project files created.');

  if (options.install) {
    const ac = new AbortController();
    const onSig = (): void => ac.abort();
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);
    s.start(`Installing dependencies with ${options.pm}...`);
    try {
      await runManagedInstall(options.pm, targetDir, ac.signal);
      s.stop('Dependencies installed.');
    } finally {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }

  p.outro(`Ready! Next steps: cd ${dirInput} && npm run verify`);
}

const isDirectEntry = (() => {
  if (typeof process === 'undefined' || typeof process.argv[1] !== 'string') {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
