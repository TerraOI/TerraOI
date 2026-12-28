# Support path and escalation (plan §17.1, §20.3 T-406)

**Status of this runbook: prepared; staffing is `<owner-set>`.** §17.1 gives mechanisms, not people. Until the owner names who answers and who may flip a switch (the [T-406 packet](../tasks/T-406-pilot-onboarding.md)'s "Assumed, decision owed: Who is on support"), every escalation target below is a **role placeholder**, never a person. Inventing an on-call rota in this file would be worse than admitting there is none.

This runbook is the employee → decision ladder. Kill-switch mechanics stay in [T-304](../tasks/T-304-kill-switch-provisioning.md); release/rollback stay in [T-404](../tasks/T-404-production-readiness.md)'s runbooks ([production-release.md](production-release.md), [rollback.md](rollback.md), [incident-notes.md](incident-notes.md), merged in [#440](https://github.com/TerraOI/TerraOI/pull/440)). Do not duplicate those procedures here — link and say which symptom maps where.

## What an employee reports, and where it goes

| Symptom class | First read (read-only) | Escalate to | Switch / rollback? |
|---|---|---|---|
| "Wrong tenant / I see another company's data" | Isolation evidence: pgTAP `010`/`020`/`025`; preflight `node scripts/check-release-preflight.mjs --env <env>` (T-404, on `main`) | `OWNER` immediately — top severity | Do **not** flip a provider switch first; freeze, capture, then follow [incident-notes.md](incident-notes.md) |
| "No answer / refused / unavailable" | Run id → which refusal key → whether evidence was empty vs failed (§8.2; §14: refusing quickly is not a successful answer) | On-call builder (`<owner-set>`) | Usually none; if a provider is poisoned, T-304 provider switch |
| "Answer cites something I should not see" | Citation re-auth path (F24); collection/project ACL (T-214, `authorize_source_access_v1`) | `OWNER` + lane that owns the ACL | Tenant suspension (`suspend_tenant_v1`) only on `OWNER` decision |
| "Invite / sign-in broken" | Host exactness (F01/F02); membership state (`invited`/`active`/`removed`) and the pending invitation claimed at sign-in. An invitee needs the newest invitation link as well as the address ([#558](https://github.com/TerraOI/TerraOI/issues/558)): if the link is lost, expired or was replaced, the admin invites the address again. A deployment without `IDENTITY_IP_RATE_LIMITER`, `IDENTITY_RATE_LIMITER` or `IDENTITY_EMAIL_RATE_LIMITER` answers sign-in requests `unavailable` ([#547](https://github.com/TerraOI/TerraOI/issues/547)) | Lane 1 (T-102/T-201) | None |
| "Upload / document missing" | Upload route 503 vs real error; the routes use `uploadDepsForRequest` (`upload-adapters.ts:91`), which returns `null` (503) when staging bindings are missing | Lane 2 | None |
| "Model / provider slow or wrong" | [T-405](../tasks/T-405-dashboards-and-alerts.md) metric set ([observability.md](observability.md); merged in [#441](https://github.com/TerraOI/TerraOI/pull/441); SQL views [#573](https://github.com/TerraOI/TerraOI/pull/573), readable only as `toi_ops_metrics`, whose login is an owner step); `provider_health` has a T-314 writer but nothing on `main` schedules the checks | On-call builder; `OWNER` for switch flip | Provider switch per T-304 (no platform switch in M1) |

## Read-only diagnostic an agent may write · `AGENT`

When a server-side diagnostic read over T-313's run audit exists, the diagnostic is:

1. run id (from the chat/UI surface the employee used);
2. audit chain: which tier answered, which provider, clearance class;
3. corpus generation pinned for that answer;
4. whether a kill switch was already on.

`public.agent_runs` (T-104) already holds a run's status, data class and corpus generations, but `chat_get_run_v1` returns only the caller's own run. The run audit that records the tier and provider is on `main` ([#717](https://github.com/TerraOI/TerraOI/pull/717)), but no role may read it ([#134](https://github.com/TerraOI/TerraOI/issues/134)). Chat writes to it only where `RUN_AUDIT_DB` is bound, which staging does not have yet. Until both change, the agent records **not run** for this half — never invents a shadow table to make a chart ([T-405](../tasks/T-405-dashboards-and-alerts.md) honesty rule).

## Kill switches — use, do not redefine

| Switch | Stops | Does not undo | Who may flip |
|---|---|---|---|
| platform | Not in M1: not a storable switch kind (pgTAP `100_lifecycle_switches` test 16; #74 / #199 §4) | — | — |
| tenant | Not a switch row: `suspend_tenant_v1` / `resume_tenant_v1` (test 15). A suspended tenant resolves no tenant context (`tenant_not_live`) | published sources; rows already written | `OWNER` only (`<owner-set>` name) |
| expert | Records one expert as `off` (`set_lifecycle_switch_v1`, `lifecycle_switch_state_v1`) | anything already answered | `OWNER` only |
| provider | Records one provider as `off`; the gateway reads it on every call and skips that provider ([#597](https://github.com/TerraOI/TerraOI/pull/597)); unreadable switches refuse the call. Production chat uses that gateway ([#910](https://github.com/TerraOI/TerraOI/pull/910)); the staging drill is owed | requests that provider already received | `OWNER` only |

**§17.1 note, restated:** cancelling new model calls does not erase data already sent. Any incident involving an uncleared provider has two halves — stop the flow, then record what left — and the second half is an audit question (T-313), not a memory exercise.

## Rollback vs support

- App/DNS/index pointer rollback → [rollback.md](rollback.md) (T-404).
- "Something is wrong for one employee" that is not a bad deploy → stay on this ladder; do not roll back the fleet to fix one membership.

## Failure outcomes

The packet's failure test, as expected outcomes. **Observed (CI)** means a test on `main` asserts it in CI run [51152204423](https://github.com/TerraOI/TerraOI/actions/runs/51152204423) (`1e378c7`); nothing here is staging evidence (#396).

| Failure | Expected, non-leaking outcome | Escalate to | Evidence on `main` | Label |
|---|---|---|---|---|
| Second invite while one is outstanding | `invite_member_v1` updates the one pending row, replaces its link and returns the same `invited` | None | `20261121190000_tenant_invitations.sql:132-143`; pgTAP `013_tenant_admin` tests 170-171 | Observed (CI) |
| Invited or removed membership signs in | No tenant scope; generic no-access page. A verified invitee with a pending, unexpired invitation, the token from its link and no membership row is claimed instead and becomes `active` | Lane 1 (T-102/T-201) | Scope: `013_tenant_admin` test 41 (a legacy `invited` fixture); `011_identity` test 16 (removed); `resolve-tenant-context.test.ts` "identity without membership grants nothing, and a removed membership grants nothing". Page: `login-view.test.ts` "an invited membership grants no access on its own"; `(tenant)/login/page.test.tsx` "shows no-access for a non-member session" and "a live session with no membership row is what reaches no-access". On `main`, `invite_member_v1` writes a `tenant_invitations` row, not an `invited` membership; `redeem_invitation_v1` claims it at sign-in ([#510](https://github.com/TerraOI/TerraOI/pull/510): `012_auth_methods` tests 20-35; `complete-magic-link.test.ts` "with no membership row, a redeemed claim is re-read and an active row lands on the workspace") | Observed (CI) |
| Link replayed on the wrong host | No session on the other host | Lane 1 (T-102) | `complete-magic-link.test.ts` "refuses tenant A's link and state cookie on tenant B's host" | Observed (CI) |
| Suspended tenant mid-pilot | Unknown-address page, nothing about the tenant | `OWNER` (who suspended it) | Signed in: `resolve-tenant-context.test.ts` "a suspended tenant produces nothing even for a member who was valid yesterday"; `login-view.test.ts` "a suspended tenant is tenant_not_live whatever the session says". Page: `src/app/(tenant)/login/page.test.tsx` "shows the unknown-address page for a suspended tenant" | Observed (CI) |
| Killed provider mid-pilot | The next cleared provider answers. With no provider left, or when the switches cannot be read, the employee reads the expert's own "unavailable" sentence. With only the verifier off, the answer is marked partial. An answer that was being written when the switch was flipped is withheld and not stored. No message names a provider or says that a switch is off | On-call builder; `OWNER` for the flip | `100_lifecycle_switches` tests 23, 32; `src/platform/gateway/provider-switch.test.ts` (the gateway skips the provider); `src/app/api/chat/production-gateway.loopback.test.ts`, describe "a provider that is switched off" (what the employee gets) | Observed (CI, in a later run than the one above), with scripted models and database |
| Bounced invite | The invitation stays pending until it is accepted or expires. The admin sees no delivery status. Every pending invitation shows the same hint: "If they haven't received it, check the address and send the invitation again." If Postmark refuses a later send to that address, the page shows the one message for every failed send. Neither text says whether the address has an account | `OWNER`, who checks the bounce ([steps](#an-invitation-that-did-not-arrive)) | Owner decision on [#461](https://github.com/TerraOI/TerraOI/issues/461). `(tenant)/admin/members/page.test.tsx` (the hint on pending invitations); `admin-ui.test.tsx` "says the email was not sent, gives no reason, and keeps the address for another try"; `admin-members-post.test.ts` "a failed send keeps the invitation, and says only that the email was not sent" | Observed (CI) for the page; a real bounce is Unverified (needs a verified sender) |

### An invitation that did not arrive

M1 does not detect bounces ([#461](https://github.com/TerraOI/TerraOI/issues/461)). "Invitation sent" means that Postmark accepted the email, not that it arrived.

1. The admin asks the person to look in their spam folder, checks the address in the invitation list, and sends the invitation again. The new link replaces the old one.
2. If it still does not arrive, the admin reports it to support with the workspace name and the time of the last invitation. Do not put the address in a GitHub issue.
3. `OWNER`: in the Postmark dashboard, open the server that sends for this environment, then its message activity, and search for the address.
4. `OWNER`: act on what Postmark shows.
   - **Bounced, wrong address:** the admin invites the correct address. The invitation to the wrong one expires.
   - **Bounced, right address:** Postmark may have stopped sending to it. Ask the person to have their mail administrator accept email from the sending domain, reactivate the address in Postmark, then ask the admin to invite again.
   - **Delivered:** the email is in the person's mailbox or was filtered there.
   - **Not found:** the email was never accepted. Check the "Email transport" line in [T-004](../tasks/T-004-infrastructure.md).
5. Tell the admin only that the address could not be reached, or that the email was delivered. Never say whether the address has a TerraOI account.

## Owner-step table

| Owner step | Blocker | Notes |
|---|---|---|
| Name on-call builder + hours | packet "Assumed, decision owed: Who is on support" | Until named, escalation stops at "builder lane" |
| Name who may flip switches | packet "Assumed, decision owed"; packet "The split" (support row) | Never the agent |
| Alert destination and thresholds | [observability.md](observability.md) (T-405); plan §18.3 (spend ceilings) | T-405 rules stay `<owner-set>` |
| Confirm no real-user support before M1-PILOT | packet ruling S8; plan §15.2 | Synthetic rehearsal only |

## Stop conditions

- A request to "just add me as admin on the tenant" → **refuse**; F05; point at T-304's negative.
- A request to paste client document text into an issue or this repo → **refuse**; AGENTS §4.7; use locators only.
- Flipping a switch without writing the reason into the audit/register → **stop** and write it first.
