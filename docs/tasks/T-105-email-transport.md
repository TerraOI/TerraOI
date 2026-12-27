# T-105 Outbound email transport

Lane: 1 · Week: 2 · Protected: no · Depends on: T-002, T-101 (must be merged before claiming)
Status: in progress (wyuinline) · code complete; staging evidence owed (T-004's "Email transport" human step, plan §20.8)
Plan refs: §4.1 step 6, §4.2, §5.1, §16 white-label email row, §20.5, §20.8; decision [#64](https://github.com/TerraOI/TerraOI/issues/64)

## Goal
The app can send a transactional email (magic link, invite, password reset, knowledge notification) through one port in `src/platform/notifications/`, from one verified TerraOI sending domain, with the tenant's display name as the sender name. Links in the email are built by the tenant host resolver, never from a global site URL. When the transport is not configured, callers get a typed `unavailable` result and never a fake "email sent".

## Owns (may edit)
- `src/platform/notifications/` (new files: the email port, one provider adapter, an in-memory fake for tests)
- `docs/tasks/T-105-email-transport.md` (status line only)

## Must not edit
- `src/platform/identity/` (T-102 and T-201 call the port; they wire it in their own PRs)
- `src/contracts/` (if a shared `EmailMessage` type is needed, request it with `needs-contract` and an ADR)
- `src/components/` email templates (T-204 owns them)
- `wrangler.jsonc` and secrets (human step, T-004)

## Contract
- `sendEmail(message, transport) → { status: "sent", providerMessageId } | { status: "unavailable" } | { status: "rejected", reason }`, where `reason` is a safe code with no provider text.
- `message` carries `to`, `subject`, `text`, optional `html`, `senderDisplayName`, optional `replyTo`. The From address is fixed by configuration and never taken from the caller or the tenant.
- The provider credential is read per call from a Worker secret (pattern: the gateway's Workers AI token, `4dd0501`), never at module load and never logged.
- The provider choice is recorded in this PR's description, with the reason and the dependency it adds (AGENTS.md §6).

## Acceptance tests (write first)
Evidence added 2026-12-22: `file:line` of the test, under `src/platform/notifications/` unless a path is given; these run in
CI's `verify` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is still unproven.

- [x] positive: a well-formed message goes to the fake transport with the configured From address and the tenant display name
      — `email.test.ts:67`
- [x] negative: a caller-supplied From address or a sender domain other than the configured one is refused
      — `email.test.ts:125` (a caller-supplied From), `:142` (a From outside the sending domain)
- [x] negative: a link whose host is not the resolved tenant host (another tenant, a `workers.dev` alias, the apex) is refused before sending
      — `email.test.ts:194` (17 foreign links, among them another tenant, a `workers.dev` alias and the
      apex; nothing is sent), `:213`
- [x] negative: header injection (CR/LF in subject, display name or recipient) is refused
      — `email.test.ts:306` (CR, LF or both in subject, display name, recipient and reply-to)
- [x] failure: missing credential → `unavailable`, and no network call is made
      — `email.test.ts:388`; `postmark-adapter.test.ts:149`; over a socket
      `postmark-loopback.test.ts:153`
- [x] failure: provider 5xx or timeout → `unavailable`; provider 4xx → `rejected` with a safe code; neither leaks provider text or the credential
      — `postmark-adapter.test.ts:173` (500, 502, 503 are `unavailable`; 401, 404, 413, 415, 422, 429 are
      `rejected` with a closed reason), `:203` (timeout), `:179` (provider text and credential in no
      result or log)
- [x] the credential never appears in a thrown error, a log line or a returned value
      — `email.test.ts:432` (a throwing transport becomes a returned `unavailable`), `:448` (no log
      line); `postmark-adapter.test.ts:179`, `:222`

## Done evidence
`pnpm verify` output. Staging check once T-004's email steps are done: one magic-link email for a synthetic address on `company1-staging.terraoi.app`, showing the From, display name and link host (headers only, no secrets).

## Out of scope
- Per-tenant sending domains and custom DKIM (post-M1)
- Automatic bounce handling (owner decision on [#461](https://github.com/TerraOI/TerraOI/issues/461)). In M1 the owner checks a missing invitation in Postmark: [support-path.md](../runbooks/support-path.md#an-invitation-that-did-not-arrive). A signed bounce notice and a "Not delivered" label are a separate decision after the pilot
- Template content and branding (T-204)
- Wiring into sign-in (T-102) and resets (T-201); invitations are wired by T-202 (#558)
