# T-201 Password sign-in, Microsoft SSO, invites and identity linking

Lane: 1 · Week: 2 · Protected: yes (`src/platform/identity/`) · Depends on: T-002, T-003, T-101, T-102; the invite claim also on T-202 PR-1b (`tenant_invitations`, [#179 ruling](https://github.com/TerraOI/TerraOI/pull/179#issuecomment-6985900913)) · Status: in progress (wyuinline) — **PR-1** merged as [#181](https://github.com/TerraOI/TerraOI/pull/181) (2026-11-20). **PR-2** [#186](https://github.com/TerraOI/TerraOI/pull/186) was closed unmerged on 2026-11-20 after the #182–#185 rulings and split: the invite claim merged as [#510](https://github.com/TerraOI/TerraOI/pull/510) and the login page password method as [#512](https://github.com/TerraOI/TerraOI/pull/512) (2026-12-16); the reset session revocation (`revoke_user_sessions_v1`, #182–#184) merged as [#522](https://github.com/TerraOI/TerraOI/pull/522) and set-password failing closed on a malformed host stamp as part of [#516](https://github.com/TerraOI/TerraOI/pull/516) (2026-12-17). The Entra issuer allow-list by routed host (#185) merged as [#575](https://github.com/TerraOI/TerraOI/pull/575), and the 10 s bound on sign-in calls (with T-102) as [#589](https://github.com/TerraOI/TerraOI/pull/589), both 2026-12-20; bounded token refresh, and no session row when the cookie check refuses, [#619](https://github.com/TerraOI/TerraOI/pull/619), merged 2026-12-22. The Microsoft button ([#557](https://github.com/TerraOI/TerraOI/issues/557), option 1) is in review as two stacked PRs: the yes/no issuer read, then the POST form. Staging evidence is owed and is blocked by [#396](https://github.com/TerraOI/TerraOI/issues/396) (T-004 §20.8). Note for T-004 staging: password grants leave from the Worker egress IPs, so GoTrue per-IP sign-in limits apply across tenants at once (#181 N5).
Plan refs: §4.2 (TOI-ADR-15), §4.1 step 6, §16 (host/session row); F02, F05 (callback registration)

## Supervisor rulings to apply (2026-11-18)
These supersede anything below that disagrees.
- **Invite claim** ([#179 ruling](https://github.com/TerraOI/TerraOI/pull/179#issuecomment-6985900913), [#186 note](https://github.com/TerraOI/TerraOI/pull/186#issuecomment-6985928849)): `redeem_invitation_v1` reads a pending, unexpired `tenant_invitations` row (T-202 PR-1b) for the routed tenant, matches the caller's **provider-verified** email (`auth.users.email` with `email_confirmed_at` set, read in the definer function, no `p_email` argument), and in one transaction inserts the membership as `active` with the invited role and marks the invitation `accepted`. Answers stay `redeemed | not_found | email_mismatch`; an expired or revoked invitation answers `not_found`. A suspended or removed membership is never resurrected by a claim. It is the only function that makes a membership active. **Amended 2026-12-24** ([#558](https://github.com/TerraOI/TerraOI/issues/558)): the claim also needs the one-time token from the invitation link ([ADR-0003 §3d](../decisions/0003-session-and-identity-carrier.md)).
- **Display name** ([#878](https://github.com/TerraOI/TerraOI/issues/878), owner decisions of 2026-12-24 and 2026-12-25):
  a person types their own display name, and it is optional. Someone who joins by invitation is asked once, at
  `/account?joined=1`, and can skip it. Members add or correct it at `/account`. Nobody writes another person's name.
  Who may see it does not change ([ADR-0021](../decisions/0021-submission-names-read.md)). Tests:
  `172_own_display_name.test.sql`, `display-name.test.ts`, `src/app/(tenant)/account/page.test.tsx`.

## Goal
The three M1 sign-in methods — magic link, email + password, Microsoft Entra SSO — all work on the
tenant origin and end in the same host-only session; an Entra identity links to the invited
`profiles` row **only** when the provider-verified email matches, and any verified identity without
an active `organisation_memberships` row gets only the generic no-access page.

## Owns (may edit)
- `src/platform/identity/` (password, Entra callback, invite claim, linking, session, reset),
  `src/app/(tenant)/login/`, `src/app/auth/`, `src/app/(tenant)/account/`
- `src/platform/identity/*.test.ts`, `supabase/tests/database/012_auth_methods.test.sql`
- if invite/reset state needs SQL: one migration
  `supabase/migrations/YYYYMMDDHHMMSS_identity_methods.sql`, timestamp agreed in the daily sync;
  migrations are protected and merged ones are never edited

## Must not edit
`src/contracts/`, `src/platform/tenancy/` (T-101), `supabase/migrations/` (no merged migration is
edited); additive `supabase/seed.sql` fixtures only in the same PR as a new migration

## Contract
`TenantContext.membershipStatus: "active"` and `createTenantContext` in
[`tenant-context.ts`](../../src/contracts/tenant-context.ts);
[`NormalizedHost`](../../src/contracts/keys.ts) for exact callback-URL allow-listing; tables
`profiles` and `organisation_memberships` (`invited | active | suspended | removed`) with
`is_active_member(uuid)` and `set_tenant_scope(uuid)` from the merged tenancy migration
`supabase/migrations/20261105060000_tenancy_core.sql` (lands with T-003). Identity proves
*who*, membership decides *whether* (F02): see
[docs/contracts/tenancy-and-context.md](../../docs/contracts/tenancy-and-context.md).

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is
still unproven.

- [x] positive: `src/platform/identity/password-signin.test.ts` — seeded `owner1@company1.test` signs
      in with a password on `company1.terraoi.app` and gets a session whose cookie is host-only,
      `Secure`, `HttpOnly`, `SameSite=Lax` — `password-signin.test.ts:228` (exact cookie attributes, no
      `Domain`) and `:242`
- [ ] positive: `src/platform/identity/entra-linking.test.ts` — Entra sign-in with a
      **provider-verified** email matching a pending invitation links to the existing profile: one
      profile row, one membership, no duplicate identity — not ticked: Supabase
      attaches the Entra identity to an existing user before our code runs, and only a staging sign-in
      can show it. Proven: first sign-in `entra-linking.test.ts:291`; 012: 21-23 (`:459`-`:468`); a
      claim by someone who already has a profile reuses it and adds one membership 84-88
      (`:972`-`:990`)
- [x] negative: same file — an unverified provider email is never auto-linked; a Microsoft account
      with no membership row sees only the no-access page; a tenant allow-listed to one Entra tenant
      ID refuses an outside account — `entra-linking.test.ts:312`, `:325`, `:342`
- [x] negative: `supabase/tests/database/012_auth_methods.test.sql` — a `suspended` or `removed`
      membership cannot scope to the tenant (`28000`) even with a valid session and the right
      organization id; a link or invite replayed against company2 creates nothing — 012: 3 (`:204`,
      suspended) and 7 (`:225`, removed), each with a live session (1 `:186`, 6 `:214`); replay on
      company2 11-15 (`:271`-`:298`), 35-36 (`:543`, `:550`); `entra-linking.test.ts:469`
- [x] negative: an invite bound to `field2@company1.test` cannot be claimed by another address, and a
      reset link opened on the wrong host yields no session — 012: 28-29 (`:497`, `:500`);
      `password-reset.test.ts:419` (wrong host)
- [x] failure: `src/platform/identity/password-reset.test.ts` — reset revokes other sessions; an
      expired and an already-used link share one safe answer, `link_invalid`; a rate-limited request
      answers `rate_limited`, which says nothing about the address, because our limiter runs before the
      provider is called and counts every address alike; Supabase's own 429 on a reset request gets the
      same answer as a 200; an Entra outage gives a generic failure and no partial session. Reworded
      by the owner's decision of 2026-12-24 ([#764](https://github.com/TerraOI/TerraOI/issues/764)) —
      sessions revoked `password-reset.test.ts:350`, `:372` and 012: 43-57 (from `:658`); links `:445`,
      `complete-magic-link.test.ts:214`, `:297`; no address enumeration `password-reset.test.ts:171`,
      our limit `password-reset.loopback.test.ts:163`, Supabase's 429 `:150`, its log line `:195`, other
      Supabase faults `:186`; Entra outage `entra-linking.test.ts:402`

## Done evidence
`pnpm verify`; `pnpm db:test` when the migration lands; staging: sign in as the seeded owner by
password **and** by Entra on `company1-staging.terraoi.app`, paste the `Set-Cookie` attributes, and
show `left@company1.test` (suspended) gets only the no-access page.

## Out of scope
Central SSO, the multi-tenant switcher, custom customer domains and a provisioning UI (plan §15.0
"Deferred after M1"); admin invite/role/project pages are T-202; reset **email branding** is T-204.
Brand chrome on `/account/set-password` is T-103/T-131 — this packet ships the functional form and
GoTrue update only.
