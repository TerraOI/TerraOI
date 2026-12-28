# T-102 Magic-link sign-in, membership gate and host-only session

Lane: 1 · Week: 1 · Protected: yes (`src/platform/identity/`) · Depends on: T-002, T-003, T-101 · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; the [#528](https://github.com/TerraOI/TerraOI/issues/528) magic-link endpoint fix merged as [#661](https://github.com/TerraOI/TerraOI/pull/661), the #641 ruling below as [#800](https://github.com/TerraOI/TerraOI/pull/800), and the proof that one real link arrives on staging is owed; [#594](https://github.com/TerraOI/TerraOI/pull/594) (#530 tenant home) and [#596](https://github.com/TerraOI/TerraOI/pull/596) (#529 token refresh) merged 2026-12-20; work before the wyu610 period also by wyuinline) — **code complete; staging evidence owed** (T-004 `SESSION_DB` provisioning and T-105 email, §20.8; [#94](https://github.com/TerraOI/TerraOI/issues/94)). Code halves **a–d** on `main` (see history below). **h** merged as [#171](https://github.com/TerraOI/TerraOI/pull/171): `#75` Hyperdrive carrier — `toi_session_worker` grants, `session-db.ts`, Data API `findHost`, ADR-0003 §3a. **i** merged as [#175](https://github.com/TerraOI/TerraOI/pull/175) ([#171](https://github.com/TerraOI/TerraOI/pull/171) review B2): the two sign-in tenancy reads are RPCs now — `current_membership_v1` and `current_policy_revision_v1` — not PostgREST table selects, and neither carries a user id. The carve-out that lets an `invited` row be read before any tenant scope can exist is recorded in [ADR-0003 §3b](../decisions/0003-session-and-identity-carrier.md) and in FAQ-0011, and pinned by pgTAP slot `017`. **D-4** merged as [#335](https://github.com/TerraOI/TerraOI/pull/335): `current_access_v1` (`20261203215000_current_access.sql`, pgTAP `018`) fills `permittedServiceKeys` and `permittedProjectIds` in `resolveTenantContext` (FAQ-0022). **FAQ-0027** merged as [#384](https://github.com/TerraOI/TerraOI/pull/384): `withTenantRpc` sends the publishable key as `apikey` (#366 ruling). [#371](https://github.com/TerraOI/TerraOI/pull/371): a client close failure in `session-db.ts` no longer masks the session result (the same fix for the T-130 inquiry path landed in `src/platform/site/adapters.ts`). [#381](https://github.com/TerraOI/TerraOI/pull/381): the `login-view.ts` and `complete-magic-link.ts` comments no longer wait on #75 (comment-only). **#385** merged as [#397](https://github.com/TerraOI/TerraOI/pull/397): one shared privileged-key check, `src/platform/tenancy/publishable-key.ts`, runs in `withTenantRpc` (`publishable_key_forbidden`), `identity/adapters.ts`, `identity/tenancy-data-api.ts` and `branding/brand-source.ts` (FAQ-0027). Prior: **a** [#30](https://github.com/TerraOI/TerraOI/pull/30), **b** [#50](https://github.com/TerraOI/TerraOI/pull/50), **c+d** [#77](https://github.com/TerraOI/TerraOI/pull/77) / [#90](https://github.com/TerraOI/TerraOI/pull/90) · **h** [#171](https://github.com/TerraOI/TerraOI/pull/171)
Plan refs: §4.2, §4.4; F02, F05 (invite part)

## Supervisor rulings to apply (2026-12-23)
[#547 ruling](https://github.com/TerraOI/TerraOI/issues/547). **In progress** (wyuinline, slice #547).
- **Three sign-in limits, each per 60 seconds, checked in this order:** 120 per IP address, 5 per email from one IP address, 30 per email across all addresses. They apply to staging and production, and the bindings may be declared in `wrangler.jsonc`.
- **The IP is `CF-Connecting-IP`,** with IPv6 clients grouped by their /64 network. A request that one limit refuses is not counted by the next, so one address cannot use up an employee's limit. The release preflight lists the three bindings as required.
- **Accepted cost:** someone using many addresses can block one person's sign-in for a short time.
- **Tests first:** one IP repeating a colleague's address cannot block that colleague from another IP; many addresses together cannot pass 30 for one email; one address cannot use up the 30; two IPv6 addresses in one /64 share a key, and two in different /64 networks do not; all three limits refuse with the same answer; a missing binding for any of them refuses sign-in.
- **Owner step:** the rate-limit namespace ids (T-004).

## Supervisor rulings to apply (2026-12-22)
[#562 ruling](https://github.com/TerraOI/TerraOI/issues/562#issuecomment-7964889358), sessions half. These supersede anything below that disagrees. **Merged** as [#726](https://github.com/TerraOI/TerraOI/pull/726) on 2026-12-22.
- **Expired sessions are deleted by `pg_cron`.** One new migration, which this packet may add, schedules `toi_identity.prune_expired_sessions_v1(now())` daily with its default 7-day grace period. The function does not change, and no role, binding or secret is added.
- **ADR-0003 §5** calls this scheduling a manual owner step. The same PR corrects that line.
- **Test first (pgTAP):** the `cron.job` row exists and calls the prune function, as `030` does for pilot inquiries.

[#684 ruling](https://github.com/TerraOI/TerraOI/issues/684#issuecomment-7964990001). **Merged** as [#725](https://github.com/TerraOI/TerraOI/pull/725) on 2026-12-22, before [T-117](./T-117-chat-composition.md) PR-6a as ruled.
- **Chat starts with at least 10 minutes left on its access token.** `readLiveSessionTokens` accepts an optional margin and passes it to `rotateSessionTokens` as `skewSeconds`. The default stays 60 s.
- **`buildSessionReader` passes 600 s**, from one named constant, so chat requests and answer ratings both get the margin ([correction](https://github.com/TerraOI/TerraOI/issues/684#issuecomment-7965187030)). Every other caller keeps 60 s. This packet may make that one-line change in [T-104](./T-104-chat-skeleton.md)'s `src/platform/chat/adapters.ts`.
- **The #529 fallback stays:** if the refresh fails, the stored token is served while it has not expired.
- **ADR-0003 §5** records the chat margin in the same PR. A release that raises the stage deadline or adds model stages must revisit it.
- **Tests first:** a chat request with 5 minutes left refreshes, and the run uses the new token; one with more than 10 minutes left makes no refresh call; a caller that passes no margin does not refresh at 5 minutes; a failed refresh at 5 minutes serves the stored token, and an expired token is never served.

[#641 ruling](https://github.com/TerraOI/TerraOI/issues/641#issuecomment-7974969635), which also settles [#772](https://github.com/TerraOI/TerraOI/issues/772#issuecomment-7974970065). Built in [#800](https://github.com/TerraOI/TerraOI/pull/800), merged. It did not block [T-117](./T-117-chat-composition.md).
- **The refresher tells a refusal from a fault.** Only a 400 from the refresh call means Supabase refused the refresh token: the new rejection `refresh_refused`. A timeout or transport error, any other error status, and a malformed or cut-off reply stay `refresh_failed`.
- **One fallback.** After a refused refresh, a failed refresh or a save that throws, `readLiveSessionTokens` reads the row again and serves its pair only if that access token has not expired. Otherwise it returns the original reason, or the reason the re-read gives when a session guard refuses it. A save that returns `false` stays `revoked`, with no fallback. The save is never retried.
- **One shared mapping in `src/platform/identity/`**, used by chat, answer ratings, the chat page, forms, admin and the three knowledge adapters. `refresh_refused`, and every rejection that means there is no live session, is `no_session` (401 or a redirect to sign in). `refresh_failed`, `store_failure` and `undecryptable` are `backend_failure` (503).
- **The login page** shows its normal form after `refresh_refused`, with no "unavailable" notice. The set-password pages are unchanged.
- **This packet may edit** [T-104](./T-104-chat-skeleton.md)'s `src/platform/chat/adapters.ts`, `src/platform/forms/forms-service.ts`, `src/platform/tenancy/admin-service.ts`, and Lane 2's `review-adapters.ts`, `submission-adapters.ts` and `upload-adapters.ts` in `src/platform/knowledge/`, with their tests, for this change. ADR-0003 §5 records the rule in the same PR.
- **Tests first:** the refresher treats 400 as refused, and 401, 409, 429, 500, a timeout and a malformed 200 each as a fault; with an expired access token, each surface answers sign-in for a refusal and 503 for a fault; a save that throws serves the stored token while it is unexpired and is `store_failure` after; a save that returns `false` is `revoked` and serves no token; a session revoked between the failed save and the re-read is refused; the login page offers its normal form after a refusal. Staging checks one refused refresh.

## Supervisor rulings to apply (2026-12-23)
[#551 ruling](https://github.com/TerraOI/TerraOI/issues/551) (owner decision), with the no-access page of [T-131](./T-131-signin-components.md).
- **Signed-in pages:** the CSRF token lasts 8 hours and is bound to the session cookie by an HMAC. A sign-in page token or another session's token is refused. **Sign-in pages** keep 30 minutes and the host-only check ([#627](https://github.com/TerraOI/TerraOI/issues/627)).
- **Sign-out:** a genuine token for this host that has only expired still signs the person out. A missing, forged or foreign token is a 403, and so is a wrong `Origin`.
- **Forms and admin actions:** a refused token saves nothing, keeps what was typed, and asks the person to reload or sign in.
- **"No access" page:** shows the sign-out form when there is a session.
- A new signed-in action uses `issueSessionCsrfToken` and `verifySessionCsrfToken`, never the sign-in pair.

[#627 ruling](https://github.com/TerraOI/TerraOI/issues/627) (owner decision).
- **Sign-in forms:** tokens stay bound to the host for 30 minutes, with no CSRF cookie. `readGuardedFormRequest` also answers 403 when `Sec-Fetch-Site` is present and not `same-origin`. A missing header passes, because the exact `Origin` check still applies.
- **Set-password** uses the session-bound token of #551 (on `main` already).
- **Tests first:** on each of the four sign-in methods, `cross-site` and `same-site` are refused with a valid token and `Origin`; `same-origin` and a missing header pass; a wrong `Origin` is refused.

[#470 ruling](https://github.com/TerraOI/TerraOI/issues/470) (owner decision, 2026-12-24), with [T-202](./T-202-tenant-admin.md) and [T-301](./T-301-forms-templates.md).
- **A request body that breaks off is a 400, never a 500, and nothing after it runs.** Sign-in, sign-out and set-password answer a bare 400. Forms and admin answer `invalid_request` in their usual JSON shape.
- **Answer feedback, submission audiences and eval review** answer 400 for this error only, with their own error codes. A body that arrives whole but is not valid is still a 422 there.
- **The invitation link and the pilot inquiry follow the same rule** ([#996 ruling](https://github.com/TerraOI/TerraOI/issues/996), 2026-12-26). `POST /auth/invitation` answers 400 with `{"error":"body_incomplete"}`, which the page shows as a connection fault with "Try again". A bare 400 there still means that the link is not complete. `POST /api/pilot-inquiry` answers 400 with an `error` sentence.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Staging evidence is owed, not waived** ([#94](https://github.com/TerraOI/TerraOI/issues/94), COORDINATION.md §6a): status reads "code complete; staging evidence owed" until T-105 ([#64](https://github.com/TerraOI/TerraOI/issues/64)) and `SESSION_DB` ([#75](https://github.com/TerraOI/TerraOI/issues/75)) land and the run is recorded. Until then `unresolvedSessionStore()` answering "unavailable" is correct behaviour.
- **Add a loopback test now:** the real callback and sign-out handlers over Node `http` (`listen(0)` on `127.0.0.1`) with the in-memory session store and email fakes; assert the `Set-Cookie` attributes on the wire (host-only, `Secure`, `HttpOnly`, `SameSite`, path) and the no-access response for `left@company1.test`.
- **Tenant context access lists, D-4** ([#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735), 2026-12-03; FAQ-0022): this packet populates `TenantContext.permittedServiceKeys` and `permittedProjectIds` from one new scoped SECURITY INVOKER RPC (for example `current_access_v1(p_organisation_id)`). In one transaction it returns the enabled `tenant_services` keys, the caller's memberships in active projects, and `policy_revision`. It is called only after `current_membership_v1` returns `active`. `resolveTenantContext` stamps the revision this RPC returns, so the pre-delivery recheck catches a mid-run revocation. A failed or malformed read raises `backend_failure`, never `[]`; a genuinely empty result is `[]` and is refused `out_of_scope`. `roles` stays `[]`, recorded as owed (FAQ-0022). The same PR corrects the stale attribution at `tenancy-data-api.ts:179-181`. The owner handed this packet over to wyu610 on 2026-12-03.
- **`apikey` on tenant RPCs** ([#366 ruling](https://github.com/TerraOI/TerraOI/issues/366#issuecomment-7402027354), 2026-12-04; FAQ-0027): this packet makes `withTenantRpc` send the publishable key as `apikey`, which #167 N1 assigned to "the T-102 wiring PR". The key is a required field, `TenantRpcConfig.publishableKey`. Builders forward `SUPABASE_ANON_KEY` without transforming it; `withTenantRpc` strips surrounding whitespace, then refuses an empty or non-printable key as `not_configured` (`publishable_key_unbound`) and a privileged one as `not_configured` (`publishable_key_forbidden`) ([#385](https://github.com/TerraOI/TerraOI/issues/385#issuecomment-7415578865) N2). Under the FAQ-0007 authorization in that ruling, one `cross-lane` PR may make that change, and only that change, in the files the ruling names. Those files belong to T-101c, T-104, T-203, T-202, T-301, T-302b, T-112, T-213, T-214, T-114, T-216, T-311 and T-312, and the ruling also names the files that open PRs #351, #340/#349, #305 and #309 add. Any other file needs a supervisor comment on #366 naming it first.
- **Privileged-key refusal** ([#385 ruling](https://github.com/TerraOI/TerraOI/issues/385#issuecomment-7415578865), 2026-12-04; FAQ-0027): this packet adds one shared, import-free check, `src/platform/tenancy/publishable-key.ts`. `withTenantRpc`, `identity/adapters.ts`, `identity/tenancy-data-api.ts` and `branding/brand-source.ts` each run it on the trimmed `SUPABASE_ANON_KEY` before any request. It refuses a key that starts with `sb_secret_`, and a key that contains a `.` but is not a legacy anon JWT. `withTenantRpc` reports `not_configured` (`publishable_key_forbidden`), and the other readers treat the key as a missing binding. Under the FAQ-0007 authorization in that ruling, one Lane 1 PR may make that change, and only that change, in the ten files the ruling names, which belong to T-101c, T-102 and T-103. Any other file needs a supervisor comment on #385 naming it first. The privileged-key literals live only in `publishable-key.ts`; nothing added to `tenant-rpc.ts`, comments included, may name them, because its source scan stays unchanged (see the ruling).

## Supervisor rulings to apply (2026-12-24)
[#531 ruling](https://github.com/TerraOI/TerraOI/issues/531) (owner decision).
- **The label of a session key is derived from the key**, with a one-way function and its own purpose string. It fits the existing `key_version` check, so there is no migration. The same key has the same label as current or as previous.
- **`v1` and `v2` are not kept.** Deploying this signs everyone out once; merge it before there are real users.
- **ADR-0003 §6a:** keep the previous key bound for at least 8 hours, the session lifetime.
- **Tests first:** a value sealed during a rotation opens after the previous key is removed; a value sealed with the old key opens during the rotation and not after; two keys get different labels; the label passes the database check.

## Goal
An invited person signs in on their tenant origin with an email magic link; a verified identity
plus an **active `organisation_memberships` row** is what grants access. Sessions are host-only
cookies, and state-changing requests require exact-Origin plus CSRF checks.

## Owns (may edit)
- `src/platform/identity/`, `src/app/(tenant)/login/`, `src/app/auth/` callback routes
- `src/platform/identity/*.test.ts`, `supabase/tests/database/011_identity*.test.sql`
- #366 ruling (FAQ-0027): under its FAQ-0007 authorization, the publishable-key change in `src/platform/tenancy/tenant-rpc.ts` and the other files and tests that ruling names, for that change only
- #385 ruling (FAQ-0027): under its FAQ-0007 authorization, the privileged-key check in the new `src/platform/tenancy/publishable-key.ts` and its test, `src/platform/tenancy/tenant-rpc.ts` and its test, and `src/platform/branding/brand-source.ts` and its test, for that change only
- D-4 ruling: one migration (`20261203215000_current_access.sql`, merged in [#335](https://github.com/TerraOI/TerraOI/pull/335); never edited — the RPC with full-signature revokes, a grant to `authenticated` and a `001` allow-list row), `supabase/tests/database/018_current_access.test.sql`, and, under a FAQ-0007 authorization named in the PR, `src/platform/tenancy/resolve-tenant-context.ts` and its test (T-101's merged files)

## Must not edit
- `src/contracts/`, `src/platform/tenancy/` (T-101) except `resolve-tenant-context.ts` and its test under the
  FAQ-0007 authorization named in the D-4 PR, and the files the #366 and #385 rulings name, each for its own change only, `supabase/migrations/` unless this packet lands its own
  `YYYYMMDDHHMMSS_identity.sql` or the D-4 `20261203215000_current_access.sql` (merged in #335; protected, timestamp agreed in the daily sync)

## Contract
`TenantContext.membershipStatus` must be the literal `"active"`
([tenant-context.ts](../../src/contracts/tenant-context.ts)); tables
`organisation_memberships`, `profiles`, `tenant_domains` and helpers `is_active_member`,
`set_tenant_scope` from the merged tenancy migration
`supabase/migrations/20261105060000_tenancy_core.sql` (lands with T-003).

## Acceptance tests (write first)
Evidence added 2026-12-22: `file:line` of the test, under `src/platform/identity/` unless a path is given (CI's
`verify` job). `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number and its
line; pgTAP runs only in CI's `database` job. Both green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is still unproven.

- [x] positive: magic link issued on `company1.terraoi.app` establishes a session whose cookie is
      host-only (`Set-Cookie` has no `Domain=`), `Secure`, `HttpOnly`, `SameSite=Lax`, and a
      `__Host-` prefix where the adapter allows it
      — `complete-magic-link.test.ts:200` (the callback's `Set-Cookie`: exact attributes, `__Host-`, no
      `Domain`); `cookie.test.ts:26`, `:32`
- [x] negative: a valid identity with **no** membership row (or status `suspended`/`invited`) sees
      the generic no-access page — not tenant branding beyond the public login surface
      — `login-view.test.ts:206` (no row), `:215` (suspended), `:224` (invited), `:281` (a denied surface
      carries no tenant name, host or id); `complete-magic-link.test.ts:472`
- [x] negative: a session cookie from `company1` is not accepted on `company2`; a callback URL for
      tenant A replayed on tenant B's host fails
      — cookie: `complete-magic-link.test.ts:527` (`host_mismatch` on company2),
      `login-view.test.ts:263`; callback: `complete-magic-link.test.ts:223` (no exchange, no session)
- [x] negative: a `POST` without a matching `Origin` and valid CSRF token is rejected
      — `request-magic-link.test.ts:147` (no `Origin`), `:160` (another origin), `:181` (missing, forged,
      foreign-host or expired CSRF token)
- [x] negative: an invite bound to `user@example.test` cannot be claimed by `User@Example.test`
      bypassing normalization, and cannot be redeemed on another tenant
      — 012: 89-93 (`:1010`-`:1094`): an address that differs only in case reaches the claim through the
      normalization alone, and without that line it finds no invitation (92); another address cannot claim
      28-29 (`:497`, `:500`); not on another tenant 35-36 (`:543`, `:550`),
      `complete-magic-link.test.ts:441`. 89-93 are from #804, green on main `9ca4bfad` ([run 51394894517](https://github.com/TerraOI/TerraOI/actions/runs/51394894517))
- [x] failure: expired / already-used magic link → safe error, no session, no tenant data;
      rate-limited request does not leak whether the address is invited
      — `complete-magic-link.test.ts:274` (no session, no membership read), `:297` (expired, used,
      refused and foreign links get one answer); `request-magic-link.test.ts:249` (an invited address and
      a stranger are answered identically, rate limited or not);
      `request-magic-link.loopback.test.ts:140`, `:155` (Supabase's own 429 gets the same answer as a 200, by the
      owner's decision of 2026-12-25, [#991](https://github.com/TerraOI/TerraOI/issues/991))

## Done evidence
`pnpm verify`, `pnpm db:test` (pgTAP for the membership/invite constraints), staging: sign in as
the seeded `owner1@company1.test`, confirm the cookie attributes in the response headers, and
confirm `left@company1.test` (suspended) gets the no-access page.

## Out of scope
Password and Microsoft SSO (T-201); admin invite UI (T-202); multi-tenant switcher UX; central SSO.
