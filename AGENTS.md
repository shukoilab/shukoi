# AGENTS.md — `@shukoilab/shukoi` Engineering & Agent Standards

This file is the authoritative operational guide for AI coding agents working in `@shukoilab/shukoi`.

## 1. Microframework Architecture & Dependency Standards

`@shukoilab/shukoi` is a multi-runtime, Web-Standards TypeScript ESM microframework built on **Hono** (`^4.13.9 || ^5.0.0`) and **Zod v4** (`^4.6.0`).

### Strict Unidirectional Module DAG

- `src/core/*` — Zero imports from `src/openapi.ts`, `src/mcp.ts`, or `src/cli.ts`, and zero optional protocol SDK imports.
- `src/index.ts` — Public `@shukoilab/shukoi` entry point re-exporting `src/core/*`.
- `src/openapi.ts` — Optional `@shukoilab/shukoi/openapi` plugin (`@hono/zod-openapi`, `@scalar/hono-api-reference`, `@hono/swagger-ui`). Depends only on `src/core/*` and optional OpenAPI peers.
- `src/mcp.ts` — Optional `@shukoilab/shukoi/mcp` plugin (`@hono/mcp`, `@modelcontextprotocol/sdk`, `@modelcontextprotocol/server`). Depends only on `src/core/*` and optional MCP peers.
- `src/cli.ts` — `shukoi` CLI scaffolder (`@clack/prompts` + Node built-ins). Must always include `AGENTS.md` in generated projects.

### Core Dependency Rules

- **Hono (`hono`)**: Use Web Standards (`Request`, `Response`, `fetch`) and Hono adapters/middleware (`hono/compress`, `hono/secure-headers`, `hono/service-worker`, `@hono/node-server`, `@hono/vercel`, `@hono/aws-lambda`, `@hono/netlify`, `@hono/cloudflare-workers`). Never use Node-only APIs inside `src/core/*`, `src/openapi.ts`, or `src/mcp.ts`.
- **Zod v4 (`zod`)**: Define all endpoint `input` (`params`, `query`, `headers`, `body`), `output`, and runtime configuration (`AppConfigSchema`) using Zod v4 schemas. Never duplicate validation with ad-hoc checks.
- **Zero Unnecessary Dependencies**: Do not add runtime dependencies to `package.json` when Hono, Zod v4, or Web/Node standard libraries already cover the need.

## 2. Non-Negotiable Engineering Invariants

1. **Focus & Complete Business Logic**:
   - Cover every scenario before writing code: happy path, secondary variants, boundary/null/empty inputs, invalid/malformed inputs, concurrency/retry/idempotency, and downstream I/O or timeout failures.
   - Fix root causes once in shared helpers; never apply symptom patches or swallow errors.
2. **Zero Guesswork & Zero Hardcoding**:
   - Verify all 3rd-party APIs, types, and runtime flags against installed `node_modules/` types or official docs before writing code.
   - Externalize all operational timeouts, limits, retry counts, hosts/ports, environment modes, and feature flags into `AppConfigSchema` (`src/core/config.ts`) or environment variables. Zero hardcoded secrets, tokens, or URLs.
3. **Zero Outdated or Unused Code**:
   - Keep zero dead exports, unused dependencies, unreachable branches, or stale comments/docstrings.
   - Remove every temporary debug print or diagnostic script before verification.
4. **Enterprise Security**:
   - Enforce AuthN/AuthZ on touched boundaries, strict Zod v4 input/output validation, `hono/secure-headers` (`overwrite: false`), `trustProxy: false` default, and bounded rate limiting/body limits.
   - Never leak PII, tokens, secrets, or raw stack traces in logs or HTTP/MCP error responses.
5. **Ultra-Fast Performance & Runtime Safety**:
   - **No Race Conditions**: Keep shared state race-free and lifecycle operations (`build()`, `dispose()`, `registerGracefulShutdown()`) idempotent.
   - **No Memory Leaks**: Bound all caches/buffers/windows and deterministically clean up timers, listeners, streams, and handles on both success and error paths.
   - **No Zombie Processes**: Call `.unref?.()` on background timers, propagate `AbortSignal` / timeouts, and drain servers cleanly on `SIGTERM`/`SIGINT`.
   - **Hot-Path Efficiency**: Zero N+1 patterns, zero unbounded loads, and zero blocking I/O in request paths.
6. **Maintainability, Modularity & Contract Docs**:
   - Keep functions small, cohesive, and shallowly nested; reuse existing `src/core/*` utilities.
   - Maintain accurate `@purpose`, `@rationale`, and `@invariants` JSDoc tags on modified modules, classes, and public APIs.

## 3. Verification Gatekeepers

Run all applicable gates before considering any task complete:

```bash
npm run verify      # build + biome ci + tsc --noEmit + vitest typecheck + knip + vitest coverage
npm run test:leak   # memory-leak & handle-drain regression suite (--expose-gc)
npm run test:perf   # performance benchmark suite
npm run test:e2e    # CLI scaffold & multi-runtime E2E parity (when CLI/templates change)
```

Never weaken assertions, skip failing checks, or leave `npm run unused` (`knip`) or `npm run ci:check` (`biome`) failing.
