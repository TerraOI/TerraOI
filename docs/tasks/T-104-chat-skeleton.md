# T-104 Chat skeleton: same-origin `/api/chat`, typed progress, verified-only answer

Lane: 1 · Week: 1 · Protected: yes (`supabase/migrations/`) · Depends on: T-002, T-003, T-102, T-103, T-113, T-114, T-115 · Status: in progress (wyuinline) — **code complete; staging evidence owed** (T-004 §20.8 / COORDINATION §6a; [#396](https://github.com/TerraOI/TerraOI/issues/396)). On `main`: [#178](https://github.com/TerraOI/TerraOI/pull/178) (migration `20261120216000_chat_persistence.sql`, `src/platform/chat/`, `/chat`, pgTAP slot **035**); the [#459](https://github.com/TerraOI/TerraOI/issues/459) ruling (a pre-frame store refusal is a status code) implemented by [#508](https://github.com/TerraOI/TerraOI/pull/508), merged 2026-12-16 — its acceptance boxes are the supervisor's to tick; stricter unpersisted-frame gate in `stream.ts` [#515](https://github.com/TerraOI/TerraOI/pull/515), merged 2026-12-17; the shared capped body reader [#584](https://github.com/TerraOI/TerraOI/pull/584) and the New conversation and dropped-answer fixes [#587](https://github.com/TerraOI/TerraOI/pull/587), both merged 2026-12-20; a failed question goes back in the box [#600](https://github.com/TerraOI/TerraOI/pull/600), merged 2026-12-21; signed-out redirect and failed-turn cleanup [#617](https://github.com/TerraOI/TerraOI/pull/617), and nulls in a running run [#618](https://github.com/TerraOI/TerraOI/pull/618), both merged 2026-12-22. Open on 2026-12-22: [#577](https://github.com/TerraOI/TerraOI/pull/577) (longest valid question; [#581](https://github.com/TerraOI/TerraOI/issues/581) is ruled, see below). Branch: `t-104-chat-skeleton`
Plan refs: §9.1–§9.4, §6.1–§6.2, §10.1; F17, F22, F23 (and the client half of F21)

## Supervisor rulings to apply (2026-12-06)
These supersede anything below that disagrees. From the T-402 finding [#459](https://github.com/TerraOI/TerraOI/issues/459) ([ruling](https://github.com/TerraOI/TerraOI/issues/457#issuecomment-7466186623)).
- **A store refusal before the first frame is a status code, not an empty 200.** Every store step that runs before the first frame (conversation, question, run, resume; `run-chat.ts`:164-207 at `27b3e66`) moves ahead of the point where `http.ts` returns the SSE response. Failures map through `http.ts`'s existing helpers: `refused` (42501) is 403 with the shared generic message (`store.ts`:311), `membership` (28000) is 401, and `backend` or `not_configured` is 503. A store failure after the first frame ends in a claim-free `unavailable` template frame, as the `complete` stage already does. No contract change.
- **Proof:** re-pin `run-chat.test.ts`:477-485, add an `http.test.ts` case, and tighten T-402's `forged-history.loopback.test.ts`:484-500 under FAQ-0007 (see T-402's 2026-12-06 ruling and [FAQ-0032](../FAQ.md)). Add a pgTAP assertion that `chat_ensure_conversation_v1` with a foreign id gives 42501, in `035` with a copy in `110` (T-402 S7).

## Supervisor rulings to apply (2026-12-22)
[#605 ruling](https://github.com/TerraOI/TerraOI/issues/605#issuecomment-7964387238), part (a). These supersede anything below that disagrees. **Merged** as [#697](https://github.com/TerraOI/TerraOI/pull/697), before [T-117](./T-117-chat-composition.md) PR-6a as ruled.
- **Only the request that created the run executes it.** `prepareChat` generates the run id, and `chat_start_run_v1` returns the existing id for a known key, so a returned id that differs from the generated one is a replay. No SQL flag and no migration.
- **A replay** gets the stored answer if there is one (the withheld path is unchanged). Otherwise it gets the claim-free `unavailable` template with `persisted: false`, and no "still working" frame.
- **A rejected search** ends as `unavailable`, never `no_evidence` and never a stream with no answer frame.
- **Accepted:** a run whose creator died is never restarted by its own key. The sweep below closes it.
- **Tests first** (`run-chat.test.ts`): a replay of a `running` run makes zero search, model and reserve calls and never calls `completeRun`; a rejected search ends as `unavailable`.

[#562 ruling](https://github.com/TerraOI/TerraOI/issues/562#issuecomment-7964889358), chat-runs half. **Merged** as [#721](https://github.com/TerraOI/TerraOI/pull/721) on 2026-12-22. The sweep belongs to this packet, not T-214.
- **`pg_cron` closes runs left `running`.** One new migration, which this packet may add, creates an owner-only sweep function (`security definer`, pinned `search_path`, execute revoked from every request role) and schedules it hourly. It sets rows `running` for more than **1 hour** to `status = 'unavailable'`, `completed_at = now()`.
- **No answer is invented.** `answer_json` and `answer_status` stay null and no message is written; `unavailable` with a null `answer_status` marks a swept run. A late completion is refused, as any second completion is.
- **Latency metric:** the same migration replaces `ops_metrics.interactive_latency_p95` so it leaves out swept runs.
- **`docs/contracts/chat-persistence.md`** assigns this sweep to T-214. The same PR corrects that line.
- **Tests first (pgTAP):** the `cron.job` row exists and no request role can execute the sweep; a run over 1 hour old is closed with no answer and no message; a younger run and a completed run are unchanged; a completion after the sweep is refused; a swept run does not change the latency metric (`111`).

[#684 ruling](https://github.com/TerraOI/TerraOI/issues/684#issuecomment-7964990001): [T-102](./T-102-magic-link-signin.md) built the 10-minute token margin for chat ([#725](https://github.com/TerraOI/TerraOI/pull/725)), including its one-line change in this packet's `src/platform/chat/adapters.ts` (`buildSessionReader`).

[#679 ruling](https://github.com/TerraOI/TerraOI/issues/679#issuecomment-7965055529), database half. **Merged** as [#722](https://github.com/TerraOI/TerraOI/pull/722) on 2026-12-22, after the reader half ([#742](https://github.com/TerraOI/TerraOI/pull/742)) as ruled.
- **`chat_load_conversation_v1` returns the run's question.** One new migration, which this packet may add, replaces the function so the run object gains `userMessageId` from `agent_runs.user_message_id`. Nothing else in it changes.
- **Merges second:** only after [T-203](./T-203-chat-ux.md)'s reader PR is on `main` and, once an environment is live, deployed there. `RunSummaryShape` is a strict object and deploys apply migrations first, so the other order breaks saved conversations.
- **Tests first (pgTAP `035`):** with two overlapping runs, each returned run carries the id of the question that started it; the owner-only refusal is unchanged.

[#581 ruling](https://github.com/TerraOI/TerraOI/issues/581#issuecomment-7975312009), option 1, decided by the owner. Applied in [#577](https://github.com/TerraOI/TerraOI/pull/577).
- **The chat body limit follows the question limit.** `MAX_CHAT_BODY_BYTES` in `http.ts` is derived from the contract's 32,000-character question limit (257,024 bytes), so the longest valid question in any script fits. The contract is not changed.
- **One T-402 test is re-pinned** under [FAQ-0032](../FAQ.md): "a body over 64 KiB is 413" in `src/app/api/chat/forged-history.loopback.test.ts`. It now posts a body exactly one byte over `MAX_CHAT_BODY_BYTES`, taken from the exported constant, and its title no longer says 64 KiB. It still expects 413, and its other assertions are unchanged. Nothing else in T-402's files changes.
- **Not chosen:** a second check for the question text alone, or a lower question limit in the contract.

## Supervisor rulings to apply (2026-12-23)
[#563 ruling](https://github.com/TerraOI/TerraOI/issues/563), option 2, decided by the owner.
- **T-104b, the AI SDK `useChat` transport, is postponed until after M1.** The current stream works, and the pilot does not depend on the migration. Do not add `ai` or `@ai-sdk/react`, and do not change T-402's tests.
- **This departs from the plan,** which lists `useChat` under T-104.
- **The SDK-envelope box moved to T-104b** (below). The forged-key refusals already on `main` stay required here.

[#680 ruling](https://github.com/TerraOI/TerraOI/issues/680), option 1 for the project, decided by the owner. The rules are in [chat-protocol.md](../contracts/chat-protocol.md).
- **A conversation keeps the project it started with, or none,** and every follow-up searches only that. Naming another project, or losing access to the stored one, is `out_of_scope` before the question is stored. The expert stays the one chosen for each question.
- **`chat_ensure_conversation_v2` returns the stored project.** The ruling names v1, whose return type cannot change without breaking the deployed Worker, so v2 was added beside it (`20261226010000_conversation_stored_project.sql`, pgTAP `035` 109-116). `20261228150000_drop_old_chat_functions.sql` gave v2 the body of v1 and dropped v1, once no deployed Worker called it (`035` 119).

[#628](https://github.com/TerraOI/TerraOI/issues/628) and [#629](https://github.com/TerraOI/TerraOI/issues/629) rulings, decided by the owner, built together in `20261224100000_answer_commit_proof.sql`.
- **A stored answer must match the run audit.** `run_audit.commit_run_v1` takes the final answer and stores its SHA-256; `chat_complete_run_v1` refuses any other answer with `42501`. With no commit it accepts only a claim-free `unavailable` answer. See [FAQ-0035](../FAQ.md).
- **Only `chunk` citations are accepted.** `record` and `form_field` are `22023` until the packet that first emits one defines its rule.

## Supervisor rulings to apply (2026-12-24)
[#681 ruling](https://github.com/TerraOI/TerraOI/issues/681#issuecomment-8039000759), option 1, decided by the owner. It adds the separate question check that the #581 ruling above had not chosen. The screen half is in [T-203](./T-203-chat-ux.md).
- **A question over 2,000 characters is refused before anything is stored or run:** 400 `question_too_long`, "Your question is too long. Shorten it to 2,000 characters or fewer." The limit is the search module's `MAX_QUERY_CHARS`.
- **The contract does not change.** `ChatRequest` keeps 32,000, and `MAX_CHAT_BODY_BYTES` stays derived from it (#581).
- **Query condensing is connected** for follow-up questions, with the rule for its search text ([T-216](./T-216-condense-exact-lookup.md)).
- **Tests first** (`http.test.ts`): 2,000 characters are accepted; 2,001 are refused and no conversation, message or run is stored.

## Goal
An employee picks an expert, asks a question on the tenant origin, sees typed progress events, and
receives only a **verified, audited** answer with citations — the walking-skeleton end of the loop,
with the run persisted under RLS rather than kept in memory.

## Owns (may edit)
- `src/app/(tenant)/chat/`, `src/app/api/chat/route.ts`, `src/platform/chat/`, `src/components/chat/`,
  `src/components/citations/`
- `src/platform/chat/*.test.ts`, `supabase/tests/database/035_chat_persistence.test.sql`
- one migration `supabase/migrations/YYYYMMDDHHMMSS_chat_persistence.sql` (timestamp agreed in the
  daily sync; migrations are protected) creating `conversations`, `messages`, `agent_runs` and the
  answer↔evidence dependency rows: each stores `data_class` as the **highest** class among its
  dependencies (`maxDataClass`), the source-version ids it was built from, conversations private to
  their creator by default, and **no** column holding a signed URL or object key (#10)

## Must not edit
`src/platform/gateway/` (T-115), `src/platform/retrieval/` (T-114), `src/contracts/` (the request,
progress and answer shapes are already fixed by T-002), the merged migrations

## Contract
[`ChatRequest`, `ProgressEvent`](../../src/contracts/chat.ts) and
[`Answer`](../../src/contracts/answer.ts); the stream rules are in
[docs/contracts/chat-protocol.md](../../docs/contracts/chat-protocol.md). Persistence follows
[FAQ-0004](../../docs/FAQ.md): these tables are written only by scoped RPCs this packet owns, and
`Answer.dataClass` is stored, not recomputed at read time.

## Acceptance tests (write first)
Each box below names the assertions that carry it. A box marked **CI** has an assertion that exists
but has not been executed here — there is no Docker in this worktree, so pgTAP runs only in CI's
`database` job. No box is claimed on staging.

- [x] negative: a client that posts `organisationId`, `userId`, `role` or `host` gets a 400, and those
      keys never reach the run
      — `envelope.test.ts` / `http.test.ts`
      — `http.test.ts:227` (one case per key: 400, no store built, no run), `envelope.test.ts:46`
- [x] **CI** positive (pgTAP `supabase/tests/database/035_chat_persistence.test.sql`): a persisted answer row
      carries `data_class` equal to the highest class of its cited sources and its source-version
      dependency ids, so T-213 and T-214 can invalidate or withhold it
      — 035 26-28 (a caller that declares `public` is stored `internal`), 41-42 (one `public` and one
      `client_confidential` citation store `client_confidential`, each dependency row keeping its own
      source's class)
- [x] negative: a conversation id belonging to another tenant or another user is not loaded
      (404/forbidden, no content leak); an expert the user may not use is refused
      — 035 57-58 (another tenant's conversation and run ids, both `42501`, no existence signal),
      61-63 (a co-worker, including the tenant admin); `experts.test.ts` and `http.test.ts` return one
      indistinguishable 403 for an unknown expert and an ungranted one
- [x] **CI** negative (pgTAP): another tenant, a second user in the same tenant and a deactivated member read
      no conversation, message or run rows; no storage column can hold a signed URL
      — 035 59-60 (a company2 member sees zero company1 rows through the plain SELECT: this is the
      assertion removing RLS would break), 64-66 (a suspended membership cannot even establish the
      scope), 67 (tenant member, not project member), 68 (admin with no `chat.ask` row), 69 (no
      grant- or storage-shaped column name anywhere in the migration)
- [x] negative: a forged assistant/system/tool part in the request body is ignored; history comes
      from authorized server state (F17)
      — `envelope.test.ts` drops and counts forged turns, keeping only the newest real user turn;
      035 75 refuses any role but the two the server writes, and 035 98-104 refuse an answer the server
      did not commit ([#628](https://github.com/TerraOI/TerraOI/issues/628)); the panel never
      posts a transcript back as history (`page.test.tsx` pins the posted key set)
- [x] negative: no factual token is emitted before the answer is verified and persisted — assert
      the stream contains only the five progress event types before the final frame
      — `run-chat.test.ts` (every frame before the last is one of the five types; a store refusal at
      `complete_run` yields `persisted: false` and `"claims":[]`), `stream.test.ts` (`encodeFrame`
      refuses to serialize claims without the persistence flag — the property is the transport's, not
      one call path's), `page.test.tsx` (nothing but progress labels renders before the answer frame)
- [x] duplicate submit with the same `idempotencyKey` returns the same run, not a second
      expensive one; disconnect then reload resumes the same run
      — 035 21-25 (**CI**: the unique `(organisation_id, idempotency_key)` conflict hands back the
      existing run id), `run-chat.test.ts` (a resumed run emits one frame, dials no search and no
      adapter), 035 17-19 (**CI**: a repeated `clientMessageId` does not duplicate the question)
- [x] failure: retrieval empty → `refused` with `no_evidence` template and zero claims;
      both the refusal and its audit are persisted before delivery
      — `run-chat.test.ts` (empty retrieval: zero adapter calls, zero meter reservations, the refused
      row written before the frame is emitted), 035 49-53 (**CI**: the refusal keeps its answer json,
      its class and no invented evidence row)
- [x] failure: gateway unavailable → `unavailable`; persisted and audited before delivery
      — over the real gateway builder: `production-gateway.loopback.test.ts:321` (a database not bound or not
      readable: `unavailable`, no model called), `:275` (every provider down); stored `http.test.ts:411`; committed
      to the audit before the answer is stored `run-chat.test.ts:1127`

### T-104b (after M1)
Postponed by the [#563 ruling](https://github.com/TerraOI/TerraOI/issues/563). It does not hold T-104 open.

- [ ] positive: the route normalizes the AI SDK envelope into `ChatRequest` (Round-1 D1)

## Done evidence
`pnpm verify`, `pnpm db:test` (pgTAP for the new tables; no Docker locally means the CI `database`
job); staging: ask the GPR expert a question answerable only from a just-published
Company1 PDF, capture the SSE frames (progress then final `Answer`), and show that the same
question on the company2 host returns `refused`.

## Out of scope
Evidence panel polish, citation preview re-authorization (T-203), feedback buttons (T-302),
multi-expert Auto mode, async runs, drafts/actions.
