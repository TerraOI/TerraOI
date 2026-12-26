# ADR-0003 The session and the identity carrier (#37, T-102)

Status: **accepted** — the supervisor's decision, given in chat on 2026-11-13; B1 of the [#171 review](https://github.com/TerraOI/TerraOI/pull/171#issuecomment-6840937458) asked for this acceptance before that PR merged, and it reaches `main` through [#175](https://github.com/TerraOI/TerraOI/pull/175). Accepted as amended, **including §3b**: the own-row membership read sets no tenant scope, and that exception is now approved rather than proposed. · Date: 2026-11-06 · Amended: 2026-11-12 (#75); 2026-11-13 (§3b, the two pre-activation reads, from the #171 review); 2026-11-20 (§3a the sixth function, §3b the host-keyed Entra issuer read, §4 reset revocation: #182, #184, #185); 2026-12-22 (§3b, the yes/no read behind the Microsoft button: #557, decided 2026-12-18); 2026-12-22 (§5, a refused or failed token refresh and a save that throws: #641, #772); 2026-12-23 (§1, the PKCE verifier leaves the login state: #625); 2026-12-23 (§3c, the invitation claim depends on email confirmation: #624); 2026-12-24 (§3d, the invitation token: #558, #624) · Deciders: supervisor ([#37](https://github.com/TerraOI/TerraOI/issues/37), comment `6693315053`, 2026-11-06T19:17:09Z; [#75](https://github.com/TerraOI/TerraOI/issues/75), 2026-11-08T23:16:53Z; acceptance given in chat, 2026-11-13); Lane 1 authored
Plan refs: §4.1 (host resolution), §4.2 (authn, cookies, CSRF, cross-host replay), §4.3 (RLS and scoped access), §6.1 (identity/access), §20.8 (human steps); F02, F05; TOI-ADR-15
Depends on: ADR-0001 (contracts), ADR-0002 (the unexposed-schema + least-privilege-login precedent)
Amendment: [#75](https://github.com/TerraOI/TerraOI/issues/75) — **how the Worker reaches the session row** (answered: Hyperdrive + `toi_session_worker`; see §3a)

## Context

T-102 must put a sign-in cookie on a tenant origin, and every RLS-protected write in M1 needs a verified
identity that reaches Postgres. Those two questions are coupled — the reason a self-signed cookie is cheap
is precisely that nothing has to be stored — and the two lanes had hardened in different directions. The
supervisor decided ([#37](https://github.com/TerraOI/TerraOI/issues/37)): **option (b), "the verified user's
own Supabase token stays on the server, behind an opaque session."**

What that decision changes, in the supervisor's words: *"T-102b (#50): `session.ts` moves from the
self-contained signed record to an opaque ID plus a session store. The signed-token envelope from #30 stays
for CSRF and login state."* And it imposes one condition that is not negotiable: *"Supabase tokens are
**never sent to the browser** … `register_source_version_v1` trusts the hash and size the Worker passes
after verifying the bytes; a browser holding a user token could call it directly and skip that check."*

This ADR records the decision and the rules that follow from it — lifetime, revocation, token refresh and
rotation, the encryption key and its lifetime — so the next agent does not have to re-read a 6 KB issue to
know why a cookie holds 43 meaningless characters.

## Decision

### 1. The cookie

`__Host-toi_session`, value = **an opaque random id**: 32 bytes from `crypto.getRandomValues`, base64url
unpadded (43 characters). It carries **no claims** — no `sub`, no host, no expiry, no tenant, nothing that
means anything on its own. Cookie rules are unchanged from T-102a and stay fail-closed: no `Domain=` ever
(structural: `CookieSpec` has no `domain` field), `__Host-` requires `Secure` and `Path=/`, `SameSite=None`
is refused, and dropping the prefix is bound to `isDevelopmentRuntime()`, never to a caller's argument
(PR #18 N1). Lifetime 8 hours, matching the row.

The `signed-token.ts` envelope from #30 stays, and is used only for the **CSRF token** and the **login
state**. A session can never be replayed as either, or the reverse: each artifact carries a `typ` claim and
the session value is not a signed token at all.

The login state does **not** carry the PKCE `code_verifier`
([#625](https://github.com/TerraOI/TerraOI/issues/625), owner decision 2026-12-23). The envelope is signed but
readable, so a verifier inside it let the cookie's holder start a Microsoft sign-in of their own and complete it
through a state issued for a magic link or a reset, where the Entra issuer allow-list is not consulted. The
server derives the verifier each time it needs it, when it creates the state and again after it verifies it:
`base64url(HMAC-SHA-256(IDENTITY_SESSION_KEY, JSON.stringify(["terraoi:login-state:pkce-verifier:v1", host, nonce])))`,
which is 43 characters and a valid RFC 7636 verifier. `IDENTITY_SESSION_KEY` has no previous-key binding, so
replacing it fails the sign-ins in progress at the signature check. They are started again, within the state's
10-minute lifetime. The deploy that made this change has the same one-time effect.

**When the routed URL is not https ([#632](https://github.com/TerraOI/TerraOI/issues/632), owner decision,
2026-12-24).** These handlers require an https `Origin`, so outside development an `http://` request URL
means that a proxy setting is wrong, not that the browser is on http.

- **Issuing a cookie is still refused.** `cookieName` throws rather than drop the prefix.
- **Signing in answers `unavailable`** (magic link, password, password reset, Microsoft). The check runs
  straight after the `Origin` check, before the body is read, a limit is counted or a provider is called.
- **Sign-out and set-password finish.** Outside development `clearedCookie` always uses the `__Host-` name
  with `Secure`. Clearing a cookie exposes nothing, and stopping here would leave a session revoked or a
  password changed behind an error.
- **Each case writes one fixed log line**, `request URL is not https`, with the host and the step only.

### 2. The row

`toi_identity.sessions` (`supabase/migrations/20261107024000_session_store.sql`), keyed by
**`base64url(SHA-256("terraoi:session-key:v1:" || id))`** — never by the id. Columns:

| | |
|---|---|
| `user_id` | the identity the provider verified; FK to `auth.users`, `on delete cascade` |
| `host` | the host it was **issued on**, normalized exactly as `tenant_domains.host` and `NormalizedHost` |
| `created_at` / `expires_at` (8 h) / `revoked_at` | lifetime and revocation, all timestamps |
| `key_version` | which key sealed the pair: a label derived from the key (§6a) |
| `access_token_ciphertext` / `refresh_token_ciphertext` | the user's Supabase pair, **encrypted at rest** |
| `token_expires_at` | the access token's own expiry, which drives the refresh rule |

The ciphertext columns carry a CHECK on the envelope shape (`<version>.<12-byte IV>.<GCM ciphertext>`), so a
plaintext Supabase JWT cannot be written into the table at all — "encrypted at rest" is a column rule, not a
review comment. pgTAP proves it, including the teeth: drop the CHECK inside a savepoint and the JWT writes,
then roll back (`supabase/tests/database/014_identity_session.test.sql`, slot **014**: 040 is taken by the
merged knowledge-uploads suite and 050 by T-213; 014 sits with the identity block).

The three cases the decision named are enforced **in SQL**, not only in the Worker: `anon` and
`authenticated` cannot read the table (grants and runtime `42501`); a revoked session does not authenticate;
a session issued on company1 does not authenticate on company2. `authenticate_session_v1` puts revocation in
the same predicate as the key match, so a caller cannot "look the row up first" and forget it.

### 3. The schema is not exposed to the Data API

`toi_identity` is not in `[api] schemas` (`supabase/config.toml` lists `public` and `graphql_public` — the
same choice ADR-0002 made for `intake`), and the migration revokes `usage` and every privilege from `public`,
`anon`, `authenticated` **and `service_role`**, RLS is enabled with no policies, and each function is revoked
by name (a per-schema default privilege does not cover functions added later — the trap recorded for `intake`
in `20261105210000_intake_service_role.sql` and [#60](https://github.com/TerraOI/TerraOI/issues/60)).

### 3a. How the Worker reaches it (#75 amendment)

**Decided ([#75](https://github.com/TerraOI/TerraOI/issues/75), 2026-11-08):** Hyperdrive plus a
dedicated role, following the ADR-0002 precedent.

- **Connection:** Hyperdrive binding `SESSION_DB`. The Worker connects as a login user that is
  `IN ROLE toi_session_worker`.
- **Grants:** `USAGE` on schema `toi_identity`, plus `EXECUTE` on the five `toi_identity.*_session_v1`
  functions and, from T-201 PR-2, on `toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)`
  ([#184](https://github.com/TerraOI/TerraOI/issues/184), 2026-11-20). That is six functions, approved
  by name. **No table grants.** The role has no privilege on `public` or any tenant table. A further
  function on this carrier needs its own supervisor ruling; this is not a standing permission.
- **Threat model:** a leaked `SESSION_DB` credential can authenticate, revoke and rotate sessions,
  but cannot read tenant data. Token material stays encrypted with the separate `SESSION_TOKEN_KEY`
  Worker secret, so the database credential alone cannot recover tokens.
- **Code:** `src/platform/identity/session-db.ts` implements `SessionStore` over that binding;
  `buildIdentityPorts` returns `null` from `sessionStore()` when `SESSION_DB` is unbound (honest
  unavailable), never a self-contained cookie.
- **Human steps (§20.8), owner:** create the login user `IN ROLE toi_session_worker` and its
  password, the Hyperdrive config, the `wrangler.jsonc` `SESSION_DB` binding under `env.staging`,
  and the `SESSION_TOKEN_KEY` secret. Recorded on [T-004](../tasks/T-004-infrastructure.md).

### 3b. The two pre-activation tenancy reads (#171 review B2)

Signing in needs tenant rows **before** any `TenantContext` exists, and `TenantContext` is exactly
what those rows produce (`src/contracts/tenant-context.ts`: `membershipId`, `membershipStatus:
"active"`, `policyRevision`). So this path cannot call `withTenantRpc`, which takes a context: it
calls the two RPCs the migration `20261113010000_scoped_identity_reads.sql` adds, as the signed-in
user, and `withTenantRpc` takes over downstream of the context (T-101c, FAQ-0011). Direct PostgREST
table selects are gone — AGENTS.md §4.2 and plan §4.3 put tenant access behind RPCs.

- **`current_policy_revision_v1(p_organisation_id uuid)`** — an ordinary tenant-scoped read, FAQ-0011
  shape: tenant argument first, `perform public.set_tenant_scope(...)` as its first statement, the
  scope live in the same transaction as the work. A refusal arrives as SQLSTATE `28000`, which the
  caller must not read as "no rows".
- **`current_membership_v1(p_organisation_id uuid)`** — the recorded **carve-out**. It sets no scope,
  because `set_tenant_scope` raises `28000` unless `is_active_member` is true
  (`20261105060000_tenancy_core.sql:214`) and the invited claim in F05 has to see its own `invited`
  row before it can become an active one. Its bound is the row set, not the scope: `user_id` comes
  from `auth.uid()` and there is **no user argument**, `memberships_read_own` is the ceiling, and both
  functions are `SECURITY INVOKER` so a definer version cannot quietly see more. `supabase/tests/
  database/017_scoped_identity_reads.test.sql` pins each of those facts, including that the invited
  user still gets `28000` from the scoped read in the tenant where they are only invited.

**A third pre-membership read ([#185](https://github.com/TerraOI/TerraOI/issues/185), 2026-11-20):
the allowed Entra issuers, keyed on the routed host.** The Entra gate runs before a membership exists,
so it cannot be a scoped read either. It must not take an organisation id from the caller: a read that
follows `p_organisation_id` lets any signed-in user probe any tenant's configuration (AGENTS.md §4.1).
The function takes the host, applies the same normalised-bare-host guard and the same active-domain
and active-organisation conditions as `resolve_tenant_host`, and resolves host → organisation inside.
The Worker passes the host from `request.url`. The grant is `authenticated` only, and an unknown host
is not distinguishable from a tenant with no issuers. What stays visible is what a visitor of that
host could learn by starting a sign-in there.

**A pre-sign-in companion ([#557](https://github.com/TerraOI/TerraOI/issues/557), decided 2026-12-18):
whether Microsoft sign-in is offered on the routed host.** `entra_sign_in_available_v1(p_host text)`
returns one boolean: whether the tenant behind the host has at least one allowed Entra issuer. The
issuer list is the one source of truth for whether Microsoft sign-in can work, so it also decides
whether the login page shows the button, and the button stays hidden until provisioning adds an issuer.
The read has the guards of the issuer read above and is keyed on the host alone. An unknown host, an
inactive one, a suspended organisation and a tenant with no issuers all answer `false`. It never
returns an issuer id, and the issuer read stays closed to `anon`. The grant is `anon` only: the login
page asks before sign-in with the publishable key, even when the browser holds a session, so
`authenticated` has no caller.

This is deliberately narrow. When the page path wires its `TenancyStore` for real, that store's
`findMembership(organisationId, userId)` should lose its user argument too, and any new read that
runs *after* a context exists goes through `withTenantRpc`, not here.

### 3c. The invitation claim depends on hosted email confirmation (#624)

**Decided by the owner ([#624](https://github.com/TerraOI/TerraOI/issues/624), 2026-12-23).**
`redeem_invitation_v1` finds a pending invitation by the caller's `auth.users` email, and
`email_confirmed_at is not null` is its only proof that the caller owns that address. That proof holds
only while the Supabase project requires email confirmation. With it off, Supabase Auth marks a
self-registered address as confirmed without mailing it. Only the token of §3d then stands between
someone who registers an invited address and its role, which may be an admin role.

- **The setting is pinned.** "Confirm email" must be on in staging and production (owner step,
  [T-004](../tasks/T-004-infrastructure.md)), and `supabase/config.toml` sets the same for the local stack.
  `check-release-preflight.mjs --hosted-auth` stops the release when the project reports
  `mailer_autoconfirm: true` or when the setting cannot be read. It is a check at deploy time: a setting
  turned off afterwards is seen only by the next deploy.
- **The claim also needs a secret**, the one-time token of §3d ([#558](https://github.com/TerraOI/TerraOI/issues/558)).
  It does not replace this setting: the token shows that the caller has the link, not who owns the address.
- **Not verified:** the endpoint (`/auth/v1/settings`) is read from
  [Supabase Auth's public source](https://github.com/supabase/auth/blob/master/internal/api/settings.go).
  The first staging run confirms it.

### 3d. The invitation token (#558, #624, 2026-12-24)

**A claim needs two things: a confirmed address and the token.** §3c, which
[#885](https://github.com/TerraOI/TerraOI/pull/885) adds, is about the first: hosted email confirmation stays
required. This section is about the second. Neither replaces the other.

A confirmed address is not proof that the person was invited by link: with email confirmation off, anyone
can register an invited address as confirmed ([#624](https://github.com/TerraOI/TerraOI/issues/624)). The owner
decided on [#558](https://github.com/TerraOI/TerraOI/issues/558) that an invitation also needs a one-time token.

- **Made on the server, stored as a hash.** Whoever writes the invitation (the admin route, or the
  owner's `--activate` run) makes 32 random bytes and gives the database only their SHA-256
  (`tenant_invitations.token_hash`). Signed-in users cannot select that column.
- **Both proofs are required.** `redeem_invitation_v1(p_organisation_id, p_token)` needs the confirmed
  address *and* the token of the live invitation in that organisation. A missing, wrong, replaced or
  expired token, or one from another organisation, answers `not_found` like an address nobody invited.
  An invitation written before this change has no hash and must be sent again.
- **Inviting again replaces the token**, so the earlier link stops working. This is also how to resend.
- **The link is `https://<tenant host>/invitation#<token>`.** Browsers do not send the part after the
  `#`, so no request log, proxy or referrer can hold it. The page removes it from the address bar before it
  sends anything, then posts it in a request body to `POST /auth/invitation` (exact Origin, capped body).
- **It survives sign-in in a cookie:** `__Host-toi_invitation`, `HttpOnly`, `Secure`, `SameSite=Lax`,
  24 hours. It is not signed, because the database decides whether it is right. A completed claim clears
  it. Someone already signed in without a membership is claimed when they open the link.
- **The answer to the page is always the same 204**, so opening a link does not show whether it is valid.
- **Never logged.** Log lines carry the host and a step name only.

Limits. The sign-in must finish in the browser that opened the invitation link; otherwise the person opens
the link again there. The page needs JavaScript. The email provider sees the whole message, link included,
and keeps it for its own retention period; the token is useless there without the invited mailbox. A mail
gateway that rewrites links and drops the `#` part breaks the link, and the page then says that it is not
complete. A bounced email is [#461](https://github.com/TerraOI/TerraOI/issues/461).

### 4. Revocation and sign-out

`POST /auth/sign-out` sets `revoked_at = now()` and clears the browser's cookies. A copied or restored cookie
authenticates nowhere from that instant — this is the property the self-signed cookie could not have, and it
is why the row exists. Revocation is host-scoped (a company1 cookie cannot revoke a company2 row) and
idempotent. If the store write fails the browser still gets its cookies cleared, but the server logs a fixed
`session_store` marker: an operator is never told a revocation happened that did not.

**CSRF tokens follow the session ([#551](https://github.com/TerraOI/TerraOI/issues/551), owner decision,
2026-12-23).** A token on a signed-in page lasts 8 hours and carries an HMAC of the session cookie value.
Every signed-in action compares it with the session on the request, so a token from a sign-in page or from
another session is refused. Sign-in pages keep a 30-minute token bound to the host only, with no CSRF
cookie ([#627](https://github.com/TerraOI/TerraOI/issues/627), owner decision, 2026-12-23). Anyone can fetch
that token, so on those forms the exact `Origin` check is the main control, and a post whose
`Sec-Fetch-Site` is present and not `same-origin` is refused too. Sign-out also accepts a genuine token for
this host that has only expired, and one whose request no longer carries a session cookie, because the
browser drops the cookie when the session ends. The exact `Origin` check applies to all of them.

**Password reset is the exception to host scope ([#182](https://github.com/TerraOI/TerraOI/issues/182),
2026-11-20).** A completed reset revokes every live session of that user on **every host of the same
organisation**, because plan §4.2 says resets "revoke other sessions" and the threat is a compromised
credential, not one stolen cookie. `revoke_user_sessions_v1` still takes the routed host and resolves
the organisation inside; the caller never passes an organisation id. An unknown or inactive host is
refused, and the same user's sessions under a different organisation are not touched. Its boolean
means "the revocation ran", including when zero rows were revoked
([#183](https://github.com/TerraOI/TerraOI/issues/183)). Session matching stays exact-host everywhere else.

**A reset revokes twice ([#626](https://github.com/TerraOI/TerraOI/issues/626), owner decision,
2026-12-23).** The first revocation runs when the recovery link is opened. The old password still signs in
until the new one is saved, so the same revocation runs again after the save. It ends the session that
saved the password too: its cookie and the set-password grant are cleared, and the user goes to `/login`
to sign in with the new password.

- Without the revocation port (`SESSION_DB` unbound) the password is not changed.
- A password update that Supabase clearly refuses (400 or 422) revokes nothing further. Any other answer
  that is neither a success nor a 5xx (401, 403 or 429, for example) also revokes nothing, as before.
- **An unknown result revokes too ([#916](https://github.com/TerraOI/TerraOI/issues/916), owner decision,
  2026-12-24).** After a timeout, a network error or a 5xx from Supabase, the password may or may not be
  saved. The same revocation runs, both cookies are cleared, and the user goes to `/login` with
  `unavailable`. The answer never says that the password was, or was not, changed. A reset that did not
  save therefore also signs the user out, and they start again from a new link.
- A revocation that fails after the save, or after an unknown result, is tried once more. If that fails
  too, the server logs a fixed `session_revocation` marker, and the user goes to `/login` with
  `unavailable`, never a success. The password is, or may be, changed by then, and the sessions that were
  not revoked last until they expire.


### 5. Token refresh and rotation

- The access token is used while live; inside a 60-second skew before `token_expires_at` the Worker refreshes
  it with the stored refresh token (`grant_type=refresh_token`, anon/publishable key only).
- Chat uses a 10-minute (600 s) skew instead ([#684](https://github.com/TerraOI/TerraOI/issues/684)). A run
  reads one token and uses it again for the check before delivery and for saving the answer, and from the
  configured limits (not measured) it can take about 4 minutes. The chat session reader passes the margin,
  so chat requests and answer ratings both get it; every other caller keeps 60 seconds. The fallback
  rule below applies, so a run that starts on the stored token may still end as `unavailable`. A
  sign-out during a run is not noticed by this change. A release that raises the stage deadline or adds
  model stages must revisit the margin.
- Supabase rotates the refresh token on use, so the new pair **overwrites** the old one in the same row
  (`rotate_session_tokens_v1` updates only a row that is still live and returns whether it did). The session
  id, the row key and the cookie never change, so a live browser is not signed out by a rotation.
- A rotation that loses a race with a sign-out is reported as revoked and is not written back.
- Every server path that carries the user's identity reads the pair through `readLiveSessionTokens`
  ([#529](https://github.com/TerraOI/TerraOI/issues/529)). The rule for a refresh that does not produce a
  saved pair is the [#641 ruling](https://github.com/TerraOI/TerraOI/issues/641#issuecomment-7974969635),
  which also settles [#772](https://github.com/TerraOI/TerraOI/issues/772#issuecomment-7974970065):
  - **Refused or failed.** Only a 400 from the refresh call means Supabase refused the refresh token:
    `refresh_refused`. A timeout or transport error, a rejected API key (401 or 403), 409, 429, 5xx and a
    malformed or cut-off reply are temporary faults: `refresh_failed`.
  - **One fallback.** After a refused refresh, a failed refresh or a save that throws, the row is read
    again and its pair is served only if that access token has not expired. Otherwise the answer is the
    original reason, or the reason the re-read gives when a session guard refuses it; a store that is
    still down is `store_failure`. This covers a provider blip inside the skew, and two requests racing
    on one refresh token: the refused one picks up the other's write-back. An expired access token is
    never handed out, and every session guard runs again on the re-read.
  - **A save that returns `false` stays `revoked`**, with no fallback. The save is never retried:
    Supabase accepts a used refresh token while it is the parent of the active one and returns the active
    one, so the next refresh recovers ([docs](https://supabase.com/docs/guides/auth/sessions)).
  - **One mapping for every surface**, `tenantFailureForTokenRejection` in `session.ts`: chat, answer
    ratings, the chat page, forms, admin and the three knowledge adapters use it. `refresh_refused`, and
    every rejection that means there is no live session, is `no_session` (401 or a redirect to sign in).
    `refresh_failed`, `store_failure` and `undecryptable` are `backend_failure` (503). So in a provider
    outage these surfaces say "temporarily unavailable" instead of sending people to sign in, which would
    fail too (accepted in the ruling).
  - **The login page** treats `refresh_refused` as signed out: the normal form, with no "unavailable"
    notice. The set-password pages are unchanged.
  - **Not verified:** the 400 is read from Supabase's current public source. The hosted project may run
    another version or settings, so staging checks a refused refresh once.
- The session's own lifetime is fixed at issue: refreshing tokens does **not** extend `expires_at`. 8 hours is
  the theft window; a longer stay means a new sign-in, not a sliding cookie.
- Retention: expired rows and rows revoked more than the grace interval ago are deleted by
  `prune_expired_sessions_v1`. `pg_cron` runs it daily at 03:37 UTC with the default 7-day grace
  interval, scheduled by `20261223010000_session_prune_cron.sql`
  ([#562](https://github.com/TerraOI/TerraOI/issues/562)); no manual step is needed.

### 6. The encryption key: binding and lifetime

`SESSION_TOKEN_KEY` — a Worker secret (`wrangler secret put SESSION_TOKEN_KEY`), a **different** secret from
`IDENTITY_SESSION_KEY`, which signs the CSRF and login-state envelopes. One key doing both would make a bug in
either a total compromise. AES-256-GCM, key derived by HKDF-SHA-256 with the info string
`terraoi:session-token-cipher:v1:<version>` and the version as additional authenticated data: the derived key
is bound to this purpose, so the secret cannot double as an HMAC key, and a row cannot be reinterpreted under
another version. A fresh 12-byte IV per seal, so two rows holding the same token never look alike.

Lifetime and rotation: `SESSION_TOKEN_KEY` is rotated by binding the new value and moving the old one to
`SESSION_TOKEN_KEY_PREVIOUS`. Rows keep the label they were sealed with (§6a), so old rows stay readable
through the window; **unbinding the previous key makes those rows undecryptable** — which is a feature:
retiring a key is also a way to destroy the credentials it protected. Any rotation window longer than 24 h is
unnecessary; `rotate_session_tokens_v1` re-seals on every refresh, so a row's ciphertext ages at most as long
as the session. No key value may enter the repo, a log, a snapshot or an agent chat (AGENTS.md §4.6).

### 6a. The key's label (#531, 2026-12-24)

**Decided by the owner ([#531](https://github.com/TerraOI/TerraOI/issues/531)).** The label in `key_version`,
which is also the `<version>` of §6, is derived from the key: the first 16 hex characters of
`HMAC-SHA-256(key, "terraoi:session-token-key-label:v1")`.

- **The same key always has the same label**, bound as current or as previous. The labels used to be `v1` and
  `v2` by position. Ending a rotation then renamed the current key, and every session sealed during the
  rotation became unreadable.
- **The label may be stored with the session. The key is never stored or logged.** The label is one-way and
  fits the existing `key_version` check, so there is no migration.
- **Keep the previous key bound for at least 8 hours**, the session lifetime, and do not start another rotation
  in that time. Removing it then ends only sessions still sealed with it.
- **`v1` and `v2` are not read any more.** Deploying this change ends every existing session once. This was
  accepted because there are no real users yet.
- **What an ended session looks like:** its row no longer decrypts, which §5 treats as a fault, not as signed
  out. Pages say the service is unavailable, API routes answer 503, and the login page shows its form with the
  "unavailable" notice. Signing in there starts a new session.

### 7. What the session is not

The session proves **who signed in on this host**. It is never a membership claim: every request re-resolves
the organization from the routed host and the current `organisation_memberships` row through T-101's
`resolveTenantContext`, so a removed or suspended member loses access on the next request however fresh the
cookie is, and `TenantContext` is still built only from server-side facts (AGENTS.md §4.1). Server-side calls
use the **user's own access token** against the Data API/PostgREST, so `auth.uid()`, RLS and the
`authenticated` grants behave exactly as written — Lane 2's capture RPCs in #32 are correct as built — and
there is **no service-role key in the Worker for this path**, and no `set local role` over a privileged
connection.

### 8. The hard condition, pinned by a test

No Set-Cookie value, no redirect target, no response body and no login-surface data contains a
Supabase-shaped JWT (`eyJ…`.`eyJ…`.`…`). In this PR that is pinned in two places. `session.ts`
issues a 32-byte opaque id and nothing else, and `src/platform/identity/session.test.ts` runs a
`eyJ….….…` pattern over the cookie value, its serialized `Set-Cookie` header, the stored row
(`JSON.stringify(row)`) and the rotation result — with the provider stub handing it real-shaped
tokens. The migration then makes a plaintext JWT **unwritable** in the token columns, and pgTAP
assertions 40–41 in the slot-014 suite prove that CHECK has teeth: drop it, and the same JWT writes
cleanly.

What is **not in this PR**: `http-response.ts`, which refuses to emit a JWT-shaped cookie value or
path so the rule is structural at the only sign-in response path, and
`src/platform/identity/browser-leak.test.ts`, which scans every byte of a *successful* sign-in plus
the view a tenant page would render. Both of those layers, and the "put the token in the cookie
value and 23 named tests fail across 6 files" property, belong to `t-102g-flow-and-routes` — the
flow-and-routes branch, which has no PR yet. Landing this migration without them is safe, because a
plaintext JWT cannot enter the table at all; that second layer is defence in depth for the HTTP
surface, and it arrives with that PR.

### 9. #38, the upload credential — the claim does not fully hold, so #38 must come back

The decision says: *"mint the signed upload URL **with the user's token** under a Storage rule limited to the
server-issued object key, so there's no service-role key there either,"* and asks this ADR to confirm it
against Supabase's Storage documentation. Checked on 2026-11-06:

- **What holds.** Uploads authorize through RLS on `storage.objects`, and *"the only RLS policy required for
  uploading objects is to grant the `INSERT` permission"*
  ([Storage Access Control](https://supabase.com/docs/guides/storage/security/access-control)). Policies can
  pin the bucket and the path with the helper functions `storage.foldername(name)`, `storage.filename(name)`
  and `storage.extension(name)` — the documented example is
  `for insert to authenticated with check ((storage.foldername(name))[1] = 'private')`
  ([Storage Helper Functions](https://supabase.com/docs/guides/storage/schema/helper-functions)). So a Storage
  rule **can** be limited to the object key the server issued, and an upload can be authorized by the user's
  own token: no service-role key is needed for that step.
- **What I could not confirm.** The signed-upload-URL half. The current Storage docs' Uploads section lists
  only Standard, Resumable (TUS) and S3 uploads
  ([Standard Uploads](https://supabase.com/docs/guides/storage/uploads/standard-uploads), updated 2026-11-05);
  the signed-upload guide URLs return 404 and the JavaScript reference page did not render for retrieval, so I
  cannot cite a current statement that a **user's** token may mint an upload token, nor that such a token is
  bound to exactly one path. Building on an unreadable page is exactly the hidden assumption AGENTS.md §7
  forbids.
- **Therefore: #38 comes back, as the decision allowed.** The question to answer there is narrower than the
  original: given that the Worker holds the user's access token (this ADR) and that a Storage INSERT policy
  restricted to a server-issued path is sufficient (verified above), which upload mechanism does TerraOI use —
  (i) the Worker proxies the bytes with the user's token, which also lets it verify size and hash before
  anything is stored (the property `register_source_version_v1` already assumes), (ii) a resumable/TUS upload
  authorized by policy, or (iii) a signed upload URL if the supervisor can cite the current contract for (a)
  and (b)? T-112's storage adapter stays unblocked on the RPC half (#32's RPCs are correct as built) and waits
  on this answer.

## Consequences

- T-102b/c/d are changed, not finished: `session.ts` is an opaque id plus a store port
  (`src/platform/identity/session.ts`, `session-store.ts`), the callback writes a row, sign-out revokes one,
  and the Supabase PKCE exchange now returns the token pair it used to discard.
-   **Sign-in needs `SESSION_DB` provisioned (T-004)** and the code says so when it is not:
  `issueSession()` throws when the session store or the token cipher is missing, and
  `buildLoginView` treats "no store wired" as "nobody is signed in" — both asserted, in
  `session.test.ts` and `login-view.test.ts`. `unresolvedSessionStore()` and
  `unresolvedTenancyStore()`, and the adapters that would install them, are on
  `t-102g-flow-and-routes` and are not part of this PR. Green unit suites here mean the guards are
  right, not that a user can sign in. The lead's daily sync should treat #75 as the critical path.
- Two Worker secrets instead of one (`IDENTITY_SESSION_KEY`, `SESSION_TOKEN_KEY`), both §20.8 human steps.
  More bindings to mint is the cost of storing credentials at all; the benefit is that a leaked signing key no
  longer yields user tokens.
- A leaked `toi_identity.sessions` table yields nothing directly replayable: cookie values are not in it, the
  keys are digests, and the pair is sealed under a secret that is not in the database. It is still a serious
  leak, which is why the retention prune and the key-retirement rule are part of the decision, not follow-ups.
- The 8-hour session and the per-request membership re-read together mean "revoked" has two meanings: revoked
  session (immediate) and revoked membership (next request). Both are needed and neither is a substitute.
-   pgTAP cannot run on the builder machines (no Docker), so CI's `database` job is the authority
  for the SQL in this ADR. The suite is written in the established 010/011/030 idiom and pins 44
  assertions, including a count of the `SECURITY DEFINER` functions so the `search_path` check
  cannot pass by there being none.

## Alternatives considered

- **(a) A privileged connection plus `set local role authenticated; set local request.jwt.claim.sub = …`.**
  Rejected by the supervisor: it puts a service-role key in the Worker (AGENTS.md §4.2 would need an ADR for
  it) and depends on the pooled-connection path that is still open in T-004.
- **(c) `SECURITY DEFINER` RPCs taking the user id as an argument.** Rejected: it changes SQL already in review
  in #32, and turns the user id into a caller-supplied value the function must prove it may act for.
- **The self-contained signed cookie (T-102's original design).** Rejected: no revocation before expiry, and no
  way to carry the user's token to Postgres without one of (a) or (c). It is the option this ADR supersedes.
- **Storing sessions in a Workers KV namespace.** Not chosen: the row's lifetime and revocation semantics are
  the point, and the credentials need the same at-rest protection wherever they live; nothing in the decision
  puts session state in KV, and inventing a second store here would be a new security surface.
- **Encrypting with the same key that signs the cookies.** Rejected outright (see §6): key reuse across signing
  and credential encryption makes one mistake total.
- **Hashing the session id with HMAC under `SESSION_TOKEN_KEY` instead of a plain SHA-256 digest.** Considered:
  marginally stronger against an attacker who has the table but not the secret. Not chosen, because the id is
  128-bit random (a dictionary attack is not available) and the tokens in the row are sealed regardless; this
  is a one-line change in `sessionStoreKey` if the supervisor prefers it, and the row key has a CHECK on its
  shape either way.

## Open questions

1. **#75** — **answered** (see §3a). Owner still owes the T-004 human steps (`SESSION_DB` login user,
   Hyperdrive config, binding, `SESSION_TOKEN_KEY`).
2. **#38** — the upload mechanism, narrowed as described in §9 (**answered** on the issue; wiring is a later packet).
3. Whether `#30`'s `hasUsableSecret` should be widened into a shared "deployment binding" helper now that two
   secrets follow the same fail-closed rule; left as a follow-up so this ADR does not touch a file under review.
4. Session concurrency: a user signing in on two devices gets two rows; nothing yet limits rows per user, and no
   admin-facing "sign out everywhere" exists. Out of scope for T-102, worth a packet.
