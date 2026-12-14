# Security Policy

## Supported Versions

| Version | Supported                 |
| :------ | :------------------------ |
| `1.x`   | Yes                       |
| `0.x`   | Best-effort (pre-release) |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using GitHub Security Advisories:

- **Private Vulnerability Reporting:** https://github.com/shukoilab/shukoi/security/advisories/new
- **Security Contact:** `shukoilab@proton.me`

### Response SLA Targets

- **Initial acknowledgment:** within 48 hours
- **Triage & severity assessment:** within 5 business days
- **Patch & coordinated disclosure:** prioritized by CVSS severity (Critical/High targeted within 7 days)

## Default Security Controls & Opt-Out Policy

`shukoi` enables Maximum Security defaults out of the box across all runtimes:

1. Multi-runtime sliding-window rate limiting (`100 req / 60s`) across HTTP & MCP
2. Spoof-proof client IP resolution (`trustProxy: false` by default)
3. `hono/secure-headers` (`overwrite: false`)
4. Strict same-origin CORS (`origin: []`)
5. CSRF / Fetch-Metadata validation (`secFetchSite: 'same-origin'`)
6. Request body size limit (`1 MiB`)
7. Request execution timeout (`30s` on non-streaming routes)
8. IP allowlist/denylist hook (`hono/ip-restriction`)
9. URL length (`2048`) & query parameter (`64`) bounds + Zod v4 strict unknown-key stripping
10. Unified HTTP + MCP `guard` & `requiredScopes` parity + production locks on public `/docs` and unauthenticated `mcp.policy: 'all'`
11. Production RFC 9457 error detail & log secret redaction

Any individual control can be tuned or explicitly disabled (`false` or `{ enabled: false }`) in `createApp()` or per-endpoint via `defineEndpoint()`.

## Provenance & Supply Chain Verification

`shukoi` releases are published from GitHub Actions via **npm OIDC Trusted Publishing** (zero static `NPM_TOKEN` secrets) with **SLSA Build Level 3** provenance and a 7-day dependency cooldown (`.npmrc` `min-release-age=7` and `ncu --cooldown 7d`).

Verify installed package signatures and provenance with:

```bash
npm audit signatures
```
