# Chat persistence

Owner: lane 1 (T-104) · Migration: [`20261120216000_chat_persistence.sql`](../../supabase/migrations/20261120216000_chat_persistence.sql) ·
Tests: [`035_chat_persistence.test.sql`](../../supabase/tests/database/035_chat_persistence.test.sql) ·
Code: [`src/platform/chat/`](../../src/platform/chat/) · Plan §9.1, §9.4, §6.2 · Functions F17, F22–F24

Shape lives in [`chat.ts`](../../src/contracts/chat.ts) and [`answer.ts`](../../src/contracts/answer.ts).
This file records what a shape cannot say: who may write these rows, in what order, and what must be
re-checked at the moment an answer becomes durable. It is the persistence half of
[chat-protocol.md](chat-protocol.md), not a replacement for it.

The HTTP wire format (plain SSE + `ChatEnvelope`) is the M1 format. The plan's AI SDK `useChat`
transport (Round-1 D1) is T-104b, which the owner postponed until after M1
([#563 ruling](https://github.com/TerraOI/TerraOI/issues/563), 2026-12-23).

## The four tables and who writes them

`conversations`, `messages`, `agent_runs`, `agent_run_evidence`. Every write goes through one of the
seven `chat_*` RPCs that `store.ts` names; `authenticated` holds **no** INSERT/UPDATE/DELETE on any
of the four, so there is no path that skips the checks (FAQ-0004). Each RPC takes
`p_organisation_id` as its first argument and opens with
`perform public.set_tenant_scope(p_organisation_id);` (FAQ-0011, #163): one PostgREST request is one
transaction, so the scope and the work are always in the same one, and nothing carries between calls.
The caller in TypeScript is [`store.ts`](../../src/platform/chat/store.ts), which cannot pass
`p_organisation_id` (compile error) and passes no actor at all — the actor is `auth.uid()` off the
signed-in user's own bearer.

There is deliberately **no user id in any chat request**. A conversation is created under the caller
and read back only by its creator; a run is read back only by the employee who requested it. Another
tenant, a second user in the same tenant, a suspended member and a project non-member each get a
refusal, not an empty result (035 tests 54-68): "no rows" and "not allowed" are different answers, and
collapsing them is how a tenancy bug reads as a quiet page.

## `chat_complete_run_v1` is the delivery gate

Chat calls it through `chat_complete_run_v2` ([#1075](https://github.com/TerraOI/TerraOI/issues/1075); 207), which first writes
the search text of a follow-up question on the running run. Every check below is still v1's, and a refusal
leaves nothing behind. No request role may call v1 itself.

One call writes the run's answer, its dependency rows and the assistant history row, in one
transaction, or writes nothing at all. Before it writes, it:

1. re-reads every cited `source_version_id` **inside the current tenant** and refuses one it cannot
   make readable with `source_version_is_readable` — 42501, no dependency row (F24, §9.4; 035 46-48);
2. recomputes `data_class` as the highest among the cited sources, the class the caller declared, and
   the class the run started with (§6.2) — the stored class is the **database's**, not the caller's, and
   a caller cannot under-declare its way out of clearance (035 27-28, 41-42);
3. records each dependency row's own class from `source_versions`, so a later permission change can be
   traced to the exact source that caused it (what T-213/T-214 need);
4. refuses a completed run being rewritten, and refuses a second `complete_run` for the same run. The one
   later change is a class raise by `review_reclass_v1`: `data_class`, `dataClass` in the answer and the
   class of the assistant row go up together, never down ([#938](https://github.com/TerraOI/TerraOI/issues/938); 165);
5. refuses an answer that is not the one the server committed to the run audit (42501,
   [#628](https://github.com/TerraOI/TerraOI/issues/628); 035 98-104). `run_audit.commit_run_v1` stores
   the SHA-256 of the answer's `jsonb`, and this function computes the same digest. With no commit it
   accepts only an `unavailable` answer with no claims, so with no audit store bound a question that
   nothing answers also ends as `unavailable`. [FAQ-0035](../FAQ.md) says what a stored answer proves;
6. refuses `record` and `form_field` citations (22023,
   [#629](https://github.com/TerraOI/TerraOI/issues/629); 035 106-107).

**Deploying `20261224100000_answer_commit_proof.sql`:** the migration first, then the app Worker, as every
deploy does. Between the two, a turn that has an audit store ends as `unavailable` and stores nothing,
because the old Worker's commit is refused. So does a turn that was committed before the migration and
completed after it. Both runs stay `running` until the sweep closes them. Answers already stored are not
touched. Keep the gap short.

An answer frame may only be delivered once that write succeeded. `run-chat.ts` marks each frame
`persisted`, and `stream.ts` refuses to encode a frame that carries claims without it — so "no factual
token before the answer is verified and persisted" (F22) is a property of the transport, not a promise
about one call path.

`refused` and `unavailable` are persisted and audited like any other outcome. A run whose write was
refused is not delivered; what the employee sees instead is the expert's own template sentence with no
claims, and the run stays `running` for the stale-run sweep (T-104), which is stated rather than hidden.

The sweep is `chat_maintenance.close_stale_chat_runs()`
([`20261223020000_stale_chat_run_sweep.sql`](../../supabase/migrations/20261223020000_stale_chat_run_sweep.sql),
[#562](https://github.com/TerraOI/TerraOI/issues/562)). `pg_cron` runs it hourly, and no request role can. It
closes a run still `running` after 1 hour: `status = 'unavailable'` and `completed_at` set, with
`answer_json` and `answer_status` left null and no `messages` row. That null `answer_status` marks a swept
run. A completion that arrives later is refused like any second completion (035 82-90).

## What must never be in these rows

No column and no answer-JSON key holding an object key, a signed URL, a storage bucket, a provider name
or a model id (#10, plan §4.4). `chat_answer_json_guard` rejects a stored answer whose JSON carries a
key matching that shape, `store.ts` validates every read against the `Answer` contract, and 035 asserts
both the guard and the absence of grant- or storage-shaped column names. A citation is a
`source_version_id` plus a quote and a span; opening the document is a separate, re-authorized call
(T-203).

`policy_revision` on `agent_runs` is the revision read at authorization time, stored with the run, so a
later "was this answer produced under the policy we think?" question has an answer (§9.4).

## Reads

`chat_load_conversation_v1` returns a conversation and its whole history to its owner, and
`chat_list_conversations_v1` returns the caller's own conversations newest-first. This is the server
state the surface rebuilds from after a reload or a disconnect; the transcript a browser posts is never
history (F17). Each run in that history carries `userMessageId`, the id of the question it was started
for (`agent_runs.user_message_id`, nullable), because `seq` is completion order and two overlapping
questions can finish out of turn
([`20261223070000_chat_history_question_id.sql`](../../supabase/migrations/20261223070000_chat_history_question_id.sql),
[#679](https://github.com/TerraOI/TerraOI/issues/679); 035 80-81). Reading one's own history is not
gated on the `chat.ask` permission area — withdrawing the right to ask must not hide what was already
answered. `conversations_owner_activity_idx` keeps the list's cost to the caller's own rows
([#689](https://github.com/TerraOI/TerraOI/issues/689); 035 117-118). There is no admin view of other employees' conversations: plan §13.1 is its own packet.

## Deliberately absent in T-104

`answer_run_outcomes` (T-214), the §13.1 admin surface, feedback and draft columns, and any expert
registry table (T-102c's `expert_grants`, T-113's `expert_versions`). Since T-117 PR-3a, grants come from
T-311's registry through `list_authorized_experts_v1`, read with the employee's token
([`expert-catalog.ts`](../../src/platform/chat/expert-catalog.ts)): only `published` releases are grants,
and a read that fails is a 503, never an empty list. Since T-117 PR-3c, the definition
and prompt of the granted release come from `gateway_config.load_expert_release_v1` over `CONFIG_DB`
([`experts.ts`](../../src/platform/chat/experts.ts)), read only after the grant and service checks pass.
No definition is held in code: without the binding, or when the read fails, the turn is a 503.
