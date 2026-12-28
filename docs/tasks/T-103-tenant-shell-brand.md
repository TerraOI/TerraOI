# T-103 Tenant shell and brand loading in `terraoi` mode

Lane: 1 · Week: 1 · Protected: no · Depends on: T-002, T-003, T-101, T-102 · Status: in progress (wyuinline) — **code complete; staging evidence owed** (COORDINATION §6a; [#396](https://github.com/TerraOI/TerraOI/issues/396), T-004 §20.8). On `main`: validator, loader and cache [#119](https://github.com/TerraOI/TerraOI/pull/119); brand rows, wired loader port and `/brand-assets` [#150](https://github.com/TerraOI/TerraOI/pull/150); tenant shell [#173](https://github.com/TerraOI/TerraOI/pull/173); FAQ-0008 kit prebuild copy into `public/brand/v<kit>/` [#501](https://github.com/TerraOI/TerraOI/pull/501) (merged 2026-12-16, second step of the [#118](https://github.com/TerraOI/TerraOI/issues/118) ruling); brand-source fix [#515](https://github.com/TerraOI/TerraOI/pull/515) (with T-105/T-130/T-104), merged 2026-12-17; platform `logoPath`/`faviconPath` at `/brand/v<kit>/` (#501 follow-up 1) [#566](https://github.com/TerraOI/TerraOI/pull/566), merged 2026-12-20; brand assets stored as wrapped base64 [#618](https://github.com/TerraOI/TerraOI/pull/618), merged 2026-12-22. The workspace links in the shell menu merged in [#847](https://github.com/TerraOI/TerraOI/pull/847) ([#658](https://github.com/TerraOI/TerraOI/issues/658)). Owed: the staging `curl -sD-` evidence below ([#396](https://github.com/TerraOI/TerraOI/issues/396)).

**Update (2026-11-10), the brand-configuration half.** #55, #62 and #118 are answered, so the blockers named above are closed: `20261116210000_brand_config.sql` creates `tenant_brands` and `tenant_brand_assets`, and `src/platform/branding/brand-source.ts` feeds the port that used to answer "no row", while `GET /brand-assets/{configVersion}/{name}` serves a host's own assets with the FAQ-0008 header set (pgTAP slot 026; §6a loopback harness for the socket claims). **Status: code complete; staging evidence owed** ([COORDINATION.md §6a](../../docs/COORDINATION.md)). Owed and named: ADR-0006's staging spike (a Workers request that proves `proxy.ts` overwrites a forged `x-toi-routed-host`) — interim workerd evidence is on [#172](https://github.com/TerraOI/TerraOI/pull/172); #38's object-storage path, which is why customer asset bytes live in the row behind a 64 KiB CHECK rather than in a bucket; and the §20.8 human steps in [T-004](T-004-infrastructure.md) that put a deploy in front of `curl` at all. The `curl -sD-` evidence below is therefore not ticked, and no acceptance box that names staging is ticked on unit evidence.

**Update (2026-11-19), the shell half.** Open as [#173](https://github.com/TerraOI/TerraOI/pull/173) (`t-103b-tenant-shell`): `src/components/tenant-shell/` and `src/app/(tenant)/layout.tsx` wrap every tenant route except login. Brand-config half is on `main` via [#150](https://github.com/TerraOI/TerraOI/pull/150). Staging `Done evidence` still owes T-004 / brand asset curls.

**Update (2026-12-26), the owner sets the brand** ([#560](https://github.com/TerraOI/TerraOI/issues/560), owner decision 2026-12-24). For the pilot, `scripts/set-tenant-brand.mjs` calls `toi_control.set_tenant_brand_v1`, which only the control-plane login may execute ([ADR-0012](../decisions/0012-control-plane-role.md)). It shares its checks and its writer with `put_tenant_brand_v1`, which stays granted to nobody, and it records each change. Tests: pgTAP slot 188 and `scripts/set-tenant-brand.test.mjs`. Steps: [pilot onboarding, step 3](../runbooks/pilot-onboarding.md#step-3-the-tenants-brand). A page for tenant admins comes after the pilot, in its own issue.
Plan refs: §5.1, §9.1; F04

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Owns** (from [#62](https://github.com/TerraOI/TerraOI/issues/62)): `src/contracts/tenant-brand.ts`, ADR-0004 to accepted for §2–§5 and §7 ([#65](https://github.com/TerraOI/TerraOI/issues/65)), and one migration for `tenant_brands` and `tenant_brand_assets`.
- **Brand asset delivery** ([#118](https://github.com/TerraOI/TerraOI/issues/118), FAQ-0008): a git-ignored `prebuild` copy of the kit into `public/brand/v<kit version>/` (and `check:structure` refuses a committed copy); customer assets through `GET /brand-assets/{configVersion}/{name}`, host from `request.url`, read by an anon definer `load_public_brand_asset(host, config_version, name)`; unknown host/version/name is one identical 404; headers `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, and for SVG `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`.
- **Done evidence adds:** `curl -sD-` for the platform logo on `terraoi.app` and a company1 logo on its host, and company1's logo path on company2's host returning the 404. The shell half may open (#55 and #62 are answered), after the #55 staging spike that proves `proxy.ts` on Workers.

## Goal
A signed-in employee on a tenant host gets the branded shell (navigation, expert list, project
picker) driven by one validated `TenantBrand`, and the `terraoi` platform mode for
`terraoi.app`/`admin.terraoi.app`.

## Owns (may edit)
- `src/platform/branding/`, `src/components/tenant-shell/`, `src/app/(tenant)/layout.tsx`,
  `src/app/layout.tsx`, `public/`
- `src/platform/branding/*.test.ts`
- `src/contracts/tenant-brand.ts` and `docs/decisions/0004-tenant-brand-contract.md`, in one ADR PR (COORDINATION §2) that moves ADR-0004 to accepted, landing before the migration ([#62](https://github.com/TerraOI/TerraOI/issues/62), [#188](https://github.com/TerraOI/TerraOI/issues/188))
- one migration for `tenant_brands` and `tenant_brand_assets` under `supabase/migrations/`, with its pgTAP file (slot `026`)

## Must not edit
`brand/` (read-only design source), any other file in `src/contracts/`, `src/platform/{tenancy,identity}/`, Lane 2 paths

## Contract
`TenantBrand` contract lands with this packet in `src/contracts/tenant-brand.ts` — **needs an ADR**
([COORDINATION.md §2](../../docs/COORDINATION.md)); until then build against
[`TenantContext`](../../src/contracts/tenant-context.ts) and the kit sources
`brand/terraoi-brand-kit/02-system/tokens.json` + `brand-config.json`, read **only** through
`src/platform/branding/` ([FAQ-0001](../../docs/FAQ.md), [brand/README.md](../../brand/README.md)).

## Acceptance tests (write first)
Evidence added 2026-12-22: `file:line` of the test, under `src/platform/branding/` unless a path is given; these run in
CI's `verify` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is still unproven.

- [x] positive: mode `terraoi` for platform hosts, `customer`/`powered` selectable only by tenant
      configuration — never by a query parameter or header
      — `load-tenant-brand.test.ts:58` (platform hosts), `:82` (the tenant's row), `:91` (the reader is
      given the host and nothing else), `:150` (a tenant row cannot ask for `terraoi`);
      `tenant-brand.test.ts:63` (an extra key is refused); `brand-cache.test.ts:67` (`?brand=customer` is
      not a key)
- [x] negative: an unknown host, or a tenant with no brand row, falls back to the platform brand
      and leaks no other customer's name, logo or colors
      — `load-tenant-brand.test.ts:70` (unknown host), `:103` (no row), `:111` (no Company1 name, color
      or logo on company2)
- [x] negative: invalid color values, an SVG/HTML asset over the size limit, a non-https support
      URL and an unresolved placeholder (`{{company}}`) are each rejected with a safe error
      — `tenant-brand.test.ts:70` (color, asset size, support URL and placeholder, each a named reason),
      `:118` (the rejected value is not echoed); `brand-rules.test.ts:114`, `:129` (an HTML asset)
- [x] negative: contrast check — white text on a light primary is refused, not shipped
      — `brand-rules.test.ts:52`; `tenant-brand.test.ts:70` (`contrast`)
- [x] failure: brand row missing/partial → platform fallback plus an admin-visible note, never a
      blank shell or a crash
      — `load-tenant-brand.test.ts:103` (missing), `:124` (partial, with a named reason), `:135` (the
      reader throws), `:160` (always a renderable shell); the admin-visible note
      `src/app/(tenant)/admin/layout.test.tsx:69`
- [x] cache: the public brand cache is hostname-keyed, bounded, and contains **no** membership data
      — `brand-cache.test.ts:23` (bounded), `:57`, `:67` (keyed by normalized host only), `:85`, `:113`
      (no identity fields, no token material)

## Done evidence
`pnpm verify`; staging: company1 host shows Company1 colors/logo/title, company2 host shows its
own, `terraoi.app` shows platform branding; `curl -sD-` shows `Cache-Control` on the brand asset
response.

## Out of scope
Email/report/manifest branding in all three modes (T-204); custom domains; form designer; admin UI.
