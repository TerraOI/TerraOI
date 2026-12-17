# src/

Application code for TerraOI: the Next.js app, the platform modules and the shared contracts. Where each kind of file goes is defined in [docs/REPO-STRUCTURE.md](../docs/REPO-STRUCTURE.md); `pnpm check:structure` enforces it.

| Folder | What is in it | Owner |
|---|---|---|
| `app/` | Routes, pages and API handlers only. Kept thin: they read the request and call a platform module. | Lane 1, except `app/api/jobs/` and `app/api/knowledge/` (Lane 2, protected, [FAQ-0005](../docs/FAQ.md)) |
| `components/` | React UI components | Lane 1 |
| `contracts/` | Zod schemas and the generated `database.types.ts`. Every type that crosses a boundary comes from here. | Protected (supervisor) |
| `platform/<module>/` | Business logic, one folder per platform module (plan §3.3). The allowed module list is in REPO-STRUCTURE.md. | By module: see `scripts/lanes.mjs`; `tenancy/`, `identity/`, `policy/` and `gateway/` are protected |
| `proxy.ts` | Next 16's proxy: stamps the routed host for pages ([ADR-0006](../docs/decisions/0006-page-host-via-proxy-header.md)) | Protected |

Tests sit next to the code they cover (`name.test.ts`). Rules that apply everywhere here, such as tenant context only from `TenantContext` and model calls only through `platform/gateway/`, are in [AGENTS.md](../AGENTS.md).
