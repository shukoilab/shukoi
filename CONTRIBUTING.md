# Contributing to `shukoi`

Thank you for contributing to `shukoi` by `shukoilab`!

## Prerequisites

- **Node.js** `>= 22.12.0` (Node 26 Active LTS or Node 24 Maintenance LTS recommended)
- **npm** `>= 11.10.0` (enforces `.npmrc` `min-release-age=7` supply-chain cooldown)
- Optional runtimes for parity testing: **Bun**, **Deno**

## Architecture & Module DAG

`shukoi` enforces a strict unidirectional dependency DAG:

- `src/core/*` has **zero** imports from `src/openapi.ts`, `src/mcp.ts`, or `src/cli.ts`, and zero optional protocol SDK imports.
- `src/index.ts` re-exports the public `"@shukoilab/shukoi"` API from `src/core/*`.
- `src/openapi.ts` (`"@shukoilab/shukoi/openapi"`) and `src/mcp.ts` (`"@shukoilab/shukoi/mcp"`) depend only on `src/core/*` and their respective optional peer dependencies.
- `src/cli.ts` (`shukoi` bin) depends on `@clack/prompts` and Node built-ins.

## Mandatory Conventional Commits

All commits to `master` must follow [Conventional Commits](https://www.conventionalcommits.org/):

| Prefix                                     | Release Bump             | Example                                                      |
| :----------------------------------------- | :----------------------- | :----------------------------------------------------------- |
| `feat:`                                    | Minor (`0.X.0`)          | `feat(mcp): add Redis McpSessionStore adapter`               |
| `fix:`                                     | Patch (`0.0.X`)          | `fix(security): handle IPv6 CIDR matching in trustProxy`     |
| `fix(deps):`                               | Patch (`0.0.X`)          | `fix(deps): update dependencies to latest verified versions` |
| `perf:`                                    | None (or Patch if `fix`) | `perf(core): preallocate rate-limit key buffer`              |
| `docs:` / `chore:` / `test:` / `refactor:` | None                     | `docs: update self-hosting Docker guide`                     |
| `feat!:` / `BREAKING CHANGE:`              | Major (`X.0.0`)          | `feat!: require Zod v4.6+`                                   |

## Local Verification Workflow

Before opening a pull request, run the single pre-flight verification gate:

```bash
npm run verify
```

This runs `biome ci .`, `tsc --noEmit`, `vitest typecheck`, `knip`, and `vitest run --coverage` (enforcing >= 95% lines, >= 90% branches, >= 95% functions).

## Pull Request Checklist

- [ ] No unused files, exports, types, or dependencies (`npm run unused` passes)
- [ ] All Biome checks pass (`npm run ci:check`)
- [ ] Strict TypeScript & type-level tests pass (`npm run typecheck && npm run test:types`)
- [ ] Unit, integration, and coverage thresholds pass (`npm run test:coverage`)
- [ ] New/updated public APIs include accurate contract docstrings and tests
