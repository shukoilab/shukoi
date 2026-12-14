# @shukoilab/shukoi

[![npm version](https://img.shields.io/npm/v/@shukoilab/shukoi.svg)](https://www.npmjs.com/package/@shukoilab/shukoi)
[![CI](https://github.com/shukoilab/shukoi/actions/workflows/ci.yml/badge.svg)](https://github.com/shukoilab/shukoi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Define your API once with Hono & Zod v4.** Auto-generate **OpenAPI 3.1**, **Scalar / Swagger UI** docs, and a hardened **Model Context Protocol (MCP) Server** for AI agents across **Cloudflare Workers, Bun, Deno, Node.js, Vercel, AWS Lambda, Netlify, Fastly Compute, and Self-Hosted Docker/Kubernetes**.

## 30-Second Quickstart

```bash
npx @shukoilab/shukoi init my-api
cd my-api
npm run verify
```

## Define Once -> HTTP + OpenAPI 3.1 + Scalar + MCP

```ts
import { createApp, defineEndpoint, respond } from '@shukoilab/shukoi';
import { openApiPlugin } from '@shukoilab/shukoi/openapi';
import { mcpPlugin } from '@shukoilab/shukoi/mcp';
import { z } from 'zod';

const getUser = defineEndpoint({
  id: 'getUser',
  method: 'get',
  path: '/users/:id',
  summary: 'Fetch a user by ID',
  input: {
    params: z.object({ id: z.string().min(1) }),
  },
  output: z.object({ id: z.string(), name: z.string() }),
  handler: ({ params }) => respond.ok({ id: params.id, name: 'Ada Lovelace' }),
});

const app = await createApp({
  meta: { title: 'Users API', version: '1.0.0' },
  openapi: { enabled: true },
  docs: { enabled: true, ui: 'scalar' },
  mcp: { enabled: true, policy: 'read-only' },
})
  .register(getUser)
  .usePlugin(openApiPlugin())
  .usePlugin(mcpPlugin())
  .build();
```

## Supported Runtimes & Self-Hosting Matrix

| Target                             | Adapter               | Probes & Graceful Drain          | Compression              |
| :--------------------------------- | :-------------------- | :------------------------------- | :----------------------- |
| **Node.js (22.12+ / 24 / 26 LTS)** | `@hono/node-server`   | `/healthz`, `/readyz`, `SIGTERM` | `hono/compress` (auto)   |
| **Bun**                            | Native `Bun.serve`    | `/healthz`, `/readyz`, `SIGTERM` | `hono/compress` (auto)   |
| **Deno**                           | Native `Deno.serve`   | `/healthz`, `/readyz`, `SIGTERM` | `hono/compress` (auto)   |
| **Cloudflare Workers**             | Web Standard `fetch`  | `/healthz`, `/readyz`            | CDN native (auto-bypass) |
| **Vercel**                         | `@hono/vercel`        | `/healthz`, `/readyz`            | CDN native (auto-bypass) |
| **AWS Lambda**                     | `@hono/aws-lambda`    | `/healthz`, `/readyz`            | `hono/compress` (auto)   |
| **AWS Lambda@Edge**                | `@hono/lambda-edge`   | `/healthz`, `/readyz`            | CDN native               |
| **Netlify**                        | `@hono/netlify`       | `/healthz`, `/readyz`            | CDN native (auto-bypass) |
| **Fastly Compute**                 | `hono/service-worker` | `/healthz`, `/readyz`            | CDN native (auto-bypass) |
| **Universal / WinterTC**           | Web Standard `fetch`  | `/healthz`, `/readyz`            | Configurable             |

## Default Security & Performance (100% Configurable / Disableable)

Every `shukoi` app ships with sliding-window rate limiting (`100 req / 60s`), spoof-proof `trustProxy: false`, `secure-headers`, strict same-origin CORS, CSRF protection, `1 MiB` body limit, `30s` timeout, URL/query bounds, runtime-aware compression (`auto`), `ETag` `304` caching, and quiet-in-production NDJSON logging—and every control can be tuned or disabled (`false` or `{ enabled: false }`).

## Documentation & Governance

- [Contributing Guide](./CONTRIBUTING.md)
- [Security Policy & OIDC SLSA L3 Provenance](./SECURITY.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Changelog](./CHANGELOG.md)
- [MIT License](./LICENSE)
