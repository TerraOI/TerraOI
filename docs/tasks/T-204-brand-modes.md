# T-204 Brand contract in all three modes: login, shell, chat, errors, email

Lane: 1 · Week: 2 · Protected: no · Depends on: T-002, T-102, T-103 (only the validator half merged as #119 and the `src/contracts/tenant-brand.ts` contract PR, per [#188](https://github.com/TerraOI/TerraOI/issues/188); the brand rows #150 and the shell #173 are not needed) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; open: none; #310, #319, #353, #374, #404 and #405 merged; the [#454](https://github.com/TerraOI/TerraOI/issues/454) phone-width captures merged in [#830](https://github.com/TerraOI/TerraOI/pull/830) and [#833](https://github.com/TerraOI/TerraOI/pull/833); staging evidence owed (T-004 §20.8); earlier: wyuinline — claimed 2026-11-15 as [PR #187](https://github.com/TerraOI/TerraOI/pull/187), branch `t-204-brand-modes`; slice 1 is mode→surface + `brand-fact` islands; the open acceptance boxes name what is missing; ADR-0004 landed via #216 so #65 markers move to `src/contracts/tenant-brand.ts`)
Plan refs: §5.1, §4.4 (public brand cache), §16 (white-label row), §20.5 (M1 subset); F04

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Sender domain** ([#64](https://github.com/TerraOI/TerraOI/issues/64), [#98](https://github.com/TerraOI/TerraOI/issues/98)): the human step is T-004's "Email transport" line (T-105), which the sentence below points at.
- **Brand-mode test** ([#65](https://github.com/TerraOI/TerraOI/issues/65)): rewrite `brand-modes.test.tsx:43-54` against the two marker values exported by `src/contracts/tenant-brand.ts` (scoped edit authorized, as in #44).
- **Security headers** ([#539](https://github.com/TerraOI/TerraOI/issues/539), 2026-12-24; no packet owned them): the ruled set is in `next.config.ts`, and `nosniff` for static files is in `public/_headers`. Tests: `scripts/security-headers.loopback.test.mjs`. Owed on staging: one check that Cloudflare does not add a second, different value.

## Goal
One validated brand object drives product identity everywhere an employee can see it — login, reset
and invite pages, the tenant shell, chat empty and error states, browser titles, manifest and favicon,
notifications and **email** — in all three modes (`terraoi`, `powered`, `customer`), with a reviewed
platform fallback and no unresolved placeholder or unverified sender anywhere.

## Owns (may edit)
- `src/platform/branding/` (loader, validation, mode resolution, fallback),
  `src/platform/notifications/` (email templates and sender configuration)
- `src/app/` (login/reset/invite pages, error boundaries, layout metadata, manifest and icon routes),
  `src/components/`, `public/`
- `src/platform/branding/*.test.ts`, `src/platform/notifications/*.test.ts`

## Must not edit
`brand/` is a read-only design source — the app reads tokens only through `src/platform/branding/`
and never imports from `brand/` ([FAQ-0001](../../docs/FAQ.md), [brand/README.md](../../brand/README.md));
also `src/contracts/` (the `TenantBrand` contract needs an ADR, [COORDINATION.md §2](../../docs/COORDINATION.md)),
`src/platform/tenancy/`, `src/platform/identity/` and Lane 2 paths

## Contract
`TenantBrand` as introduced with [T-103](./T-103-tenant-shell-brand.md): display and legal names,
descriptor, logo, favicon, primary/on-primary/accent colors, attribution, report owner, email sender
name, verified sender and reply-to, document prefix, support links, locale, timezone. Until that
contract is merged, read `tokens.json` and `brand-config.json` **only** inside
`src/platform/branding/` and keep the shape identical. The mode is tenant configuration resolved from
the host-resolved organization (F04 in
[docs/contracts/tenancy-and-context.md](../../docs/contracts/tenancy-and-context.md)), never a request
parameter.

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is
still unproven.

- [x] positive: `src/platform/branding/brand-modes.test.ts` — each mode renders its surface set:
      `terraoi` on platform hosts, `powered` with attribution, `customer` without provider attribution
      in product content, across login, shell, chat empty/error and email — `brand-modes.test.ts:66`,
      `:72`, `:78`, `:93`; platform hosts `load-tenant-brand.test.ts:58`; login `src/components/auth/brand-modes.test.tsx:40`, `:45`, `:59`; shell
      `tenant-shell.test.tsx:87`; chat `chat-brand-mode.test.tsx:31`, `:41`; email
      `email-templates.test.ts:87`, `:133`
- [ ] positive: `src/platform/notifications/email-branding.test.ts` — invite, reset and knowledge
      notifications carry the tenant display name, a **verified** sender and reply-to, and a link whose
      host is that tenant's origin — not ticked: "verified" is not
      proven for either address. The sending domain's verification is a human step (T-004), and no reader yet
      takes the reply-to from the tenant's stored row. Nothing in the app sends these emails yet (#771 review,
      N2). Proven for the module: all three emails reach the transport with the tenant name, the configured
      From address, the reply-to they were given and links on the tenant's host
      `email-branding.test.ts:306`; a bad reply-to or another host's is refused `:364`; a From outside the
      sending domain is refused `src/platform/notifications/email.test.ts:142`
- [x] negative: `?brand=`, a header, a cookie or a query parameter cannot select the mode, and a brand
      row for another tenant is never served or cached under this host —
      `src/app/(tenant)/layout.test.tsx:264` (headers, query), `manifest.webmanifest/route.test.ts:153`
      (query, headers, cookie); another tenant's row `load-tenant-brand.test.ts:111`, cached `:188`; 026:
      20 (`:274`)
- [x] negative: `customer` mode still shows the real `company1.terraoi.app` host and keeps required legal
      disclosures; an SVG/HTML upload, unverified sender, non-https support URL, invalid color, failed
      contrast pair and unresolved `{{company}}` are each rejected — legal
      disclosure in customer mode `src/app/(tenant)/legal/page.test.tsx:87`, required by the contract
      `brand-modes.test.ts:125`, linked from the sign-in pages `src/components/auth/brand-modes.test.tsx:85`
      (the owner approved the wording in #776, with no legal review; a tenant privacy notice is
      [#782](https://github.com/TerraOI/TerraOI/issues/782)); real host `brand-modes.test.ts:113`; SVG/HTML `brand-rules.test.ts:129`, `:142`; sender
      `src/platform/notifications/email.test.ts:142`; URL, color, contrast and placeholder
      `src/platform/branding/tenant-brand.test.ts:70`-`:87`
- [x] failure: a missing or partially invalid brand row yields the reviewed platform fallback plus an
      admin-visible note — never a blank shell, a crash, or an email from an unverified domain — the
      note in the admin layout `src/app/(tenant)/admin/layout.test.tsx:69`, and its component
      `brand-fallback-banner.test.tsx:8`; fallback
      `load-tenant-brand.test.ts:103`, `:124`, `:160`; email `email-branding.test.ts:122`, `:143`
- [x] cache: the public brand cache is hostname-keyed and bounded, holds **no** membership data, and a
      configuration-version change invalidates it within the documented TTL — `brand-cache.test.ts:23`
      (bounded), `:57`, `:67`, `:76` (host-keyed), `:85` (no membership data); a change is served once
      the TTL ends `load-tenant-brand.test.ts:204`. Proven for the module: no production caller passes
      `cache: true` yet

## Done evidence
`pnpm verify`; staging: Company1 shows its names, colors and logo in `customer` mode, the same tenant
switched to `powered` shows attribution, `terraoi.app` shows platform branding, and a staging invite
email shows the verified sender (headers pasted, no secret values). Phone width (plan §20.5 "mobile",
[#454](https://github.com/TerraOI/TerraOI/issues/454)): login and chat at 375 px in all three modes, captured locally in
[docs/evidence/T-204/](../evidence/T-204/README.md); the staging captures are owed with the rest.

## Out of scope
Printed reports and PDF/Word export branding, custom customer domains, a brand editor UI and the
control-plane UI (plan §15.0 "Deferred after M1"); first shell load in `terraoi` mode was T-103;
sending-domain setup is a human step in [T-004](./T-004-infrastructure.md) ("Email transport", for [T-105](./T-105-email-transport.md)).
