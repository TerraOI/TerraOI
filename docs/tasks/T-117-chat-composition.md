# T-117 Production chat composition root

Lane: per slice. PR-1, PR-2, PR-3a, PR-3c, PR-6a, PR-6b and PR-8 are **Lane 1** (`src/platform/chat/`, owned by [T-104](./T-104-chat-skeleton.md); `scripts/lanes.mjs`:9). PR-3b, PR-4, PR-5a and PR-5b are **Lane 2** (`scripts/lanes.mjs`:19-24), with PR-4, PR-5a and PR-5b owned per D-1. PR-7 is **`cross-lane`** (AGENTS.md:35): it edits Lane 2 `src/platform/agents/compose.ts` and `src/platform/gateway/verifier-pass2.ts`, plus Lane 1 `run-chat.ts`. The label and reason go on the PR. · Week: 1 demo target (plan §20.3), landing week 3+ · Protected: yes. PR-4 is `supabase/migrations/`. PR-5a, PR-5b and PR-7 (`verifier-pass2.ts`) are `src/platform/gateway/`. The owner step is `wrangler.jsonc`. All of these are in [`.github/CODEOWNERS`](../../.github/CODEOWNERS):7-22. PR-1, PR-2, PR-3a/3b/3c, PR-6a/6b and PR-8 touch only unprotected paths. · Depends on: T-104 (packet in progress: code complete, staging evidence owed; [T-104](./T-104-chat-skeleton.md):3). T-114 (packet in review; #160/#162 on main). T-216 (packet in progress; PR-1–3 #247/#258/#266 merged). T-311 (packet in progress; PR-1 #221, PR-2 #239 merged). T-313 (packet in progress; PR-8–PR-10 #263/#264/#278 merged, and #278 is the `createProductionMeterPort` seam at `ledger-sql.ts`:158-172). T-115 (packet in progress; parts a–d and f on main). **T-116** (in progress, wyuinline; it owns the production `GatewayDeps` builder under the #178 ruling, [T-116](./T-116-provider-configuration.md):12, 20). Open PRs: #295 (R-5 `/rest/v1`; creates `adapters.test.ts`), #322 (`recheck` dep), #308 (compose delimiters). There are also two unowned items: a durable SQL `RunAuditStore` (D-9) and an expert publication path (D-5).
Status: blocked as a packet. No slice is claimable today. **PR-1** is ready once #295 and #322 merge. **PR-2** is blocked on D-6, D-13 and #295. **PR-3a** is blocked on D-2, D-4 and D-12. **PR-3b** is blocked on D-3 and PR-4. **PR-3c** is blocked on D-3, D-5, PR-3a and PR-3b. **PR-4** is blocked on D-1, D-3 and D-14. **PR-5a** is blocked on D-1, D-8 and PR-4. **PR-5b** is blocked on D-1, D-7, D-8, D-12, D-14, PR-5a and the durable `RunAuditStore` (D-9). **PR-6a/6b** are blocked on PR-5b and PR-7. **PR-7** is blocked on D-9, #308 and the durable `RunAuditStore` owner. **PR-8** is blocked on D-11 and PR-3a. Tracks issue [#297](https://github.com/TerraOI/TerraOI/issues/297).
Plan refs: §8.1 (collection bindings), §9.3 (no unverified tokens streamed), §9.4 (handleChat order, `persistFinalAndAuditBeforeDelivery`), §12.3 (budget authority, burst limit, audit ledger), §12.4 (chain walking, clearance, tenant narrowing), §15.0, §15.1 TOI-05 exit evidence, §17.1 (M1 switches), §20.3 (week-1 demo), §20.8 (owner steps); F19, F20, F22, F36, F40

## Decisions this packet needs
Every decision here is open. Each recommendation is the drafter's, and the supervisor rules. Nothing below is decided until a ruling is linked here.

- **D-0 Packet id.** *Drafted as T-117 per recommendation (a); rename if ruled otherwise.* "T-104b" is already reserved for the AI SDK `useChat` transport (Round-1 D1; [`docs/contracts/chat-persistence.md`](../contracts/chat-persistence.md):12-13, [T-104](./T-104-chat-skeleton.md):37-40). Options: (a) rename this packet (for example to T-104c or T-117) and rename the file to match; (b) re-scope T-104b and give the transport a new id. *Recommend (a)*, because two merged docs already reference the transport.
- **D-1 Ownership overlap with T-116.** T-116 owns the production `GatewayDeps` builder, the CONFIG_DB configuration repository and the tenant-policy read ([T-116](./T-116-provider-configuration.md):12, 15, 19-20, 39-40). The TOI-016 proposal's PR-a and PR-b duplicate that scope. Options: (a) T-116 delivers PR-4, PR-5a and PR-5b; this packet keeps the chat slices and consumes T-116 through a `Consumes:` line (FAQ-0012); (b) PR-4 and PR-5 are reassigned here under a FAQ-0007-style scoped authorization. *Recommend (a)*: one owner for the gateway builder, as the #178 ruling already says. The pgTAP slot follows from this ruling (see PR-4).
- **D-2 Catalog seam shape.** `ExpertCatalog.grants(context)` takes no token ([`deps.ts`](../../src/platform/chat/deps.ts):66-68). `ChatHttpDeps.catalog` is a static field built before the session resolves ([`http.ts`](../../src/platform/chat/http.ts):57; [`adapters.ts`](../../src/platform/chat/adapters.ts):205). The catalog is read at `http.ts`:204-214 and again, through `http.ts`:219, at `run-chat.ts`:125-131. Options: (a) replace `catalog` with a per-request factory on `ChatHttpDeps` (new, for example `catalogFor(context, accessToken)`) that `http.ts` calls after `session()`; (b) widen the port to `grants(context, accessToken)`; (c) move the catalog into `runDeps(context, accessToken)`. *Recommend (a)*. The token stays bound in the composition root, the `ExpertCatalog` port is unchanged, and the pre-flight read and the in-run read use the same instance. Coordinate with #322, which edits `adapters.ts`, `deps.ts` and `run-chat.ts` (not `http.ts`) and adds a required `recheck(context)` to `ChatRunDeps`.
- **D-3 Server-path source of expert definitions and prompt bodies** (security, needs a ruling). `expert_definitions` (which carries the `model_chains` column) and `prompt_templates` are closed to every request role (#143 B8, #221 N1; [`20261120218000_experts_and_prompts.sql`](../../supabase/migrations/20261120218000_experts_and_prompts.sql):349, 370, 1017-1033). `list_authorized_experts_v1` returns only key, version, service and status, and it deliberately withholds `collection_bindings` from members ([`20261126180000_list_authorized_experts.sql`](../../supabase/migrations/20261126180000_list_authorized_experts.sql):4-9, 13-51). Options: (a) a new SECURITY DEFINER `gateway_config.load_expert_release_v1(p_org uuid, p_expert_key text, p_expert_version text)` (new) for `toi_gateway_config` over CONFIG_DB, following the #134 pattern and FAQ-0010; (b) a separate NOLOGIN role for expert reads; (c) keep in-code definitions for M1 and let the catalog decide grants only. *Recommend (a) or (b)*, chosen by the supervisor. Option (c) keeps the `gpr-field-officer`/`uav-compliance` pairing that conflicts with ruling #83 ([`experts.ts`](../../src/platform/chat/experts.ts):40-81). Its `INSTRUCTION_BODIES` keys also do not match the seeded experts `uav-expert`/`gpr-expert` or their prompt ids `uav-expert-system`/`gpr-expert-system` (`experts.ts`:90-96). Under (a) or (b), these binding rules apply:
  - The privileged loader runs outside FAQ-0011's `auth.uid()` check, so tenant isolation on this path rests on the call site.
  - The loader is called only after the user-token `list_authorized_experts_v1` read has returned the grant.
  - All three arguments come from that grant row. `p_org` comes only from `TenantContext.organisationId`.
  - The release is built through `resolveAuthorizedExpert` ([`registry.ts`](../../src/platform/agents/registry.ts):130-187), which pins the version and never falls back to a newer one.
  - `collection_bindings` and prompt bodies stay server-side and never reach a frame or a member-token response.
- **D-4 `permittedServiceKeys` in production** (tenancy, needs a ruling). `TenantContext.permittedServiceKeys` and `permittedProjectIds` are always `[]` ([`tenancy-data-api.ts`](../../src/platform/identity/tenancy-data-api.ts):176-185). Every wired expert is therefore refused `out_of_scope` (`experts.ts`:183-190), and `resolveAuthorizedExpert` refuses it too (`registry.ts`:143-153). Options: (a) the T-101c/T-202 owner populates the field from enabled `tenant_services` through a scoped read; (b) derive it from the `list_authorized_experts_v1` rows, which already join enabled `tenant_services`; (c) change `resolveExpertAccess` to trust the RPC's `service_key`. *Recommend (a)*: it keeps `TenantContext` the single tenancy source (AGENTS.md §4.1, line 49). Options (b) and (c) move a tenancy decision into chat.
- **D-5 Unpublished releases and the publication path.** Both seeded experts are `registered`, not `published` (`20261120218000_experts_and_prompts.sql`:983, 1013). `resolveAuthorizedExpert` refuses them as `version_not_published` (`registry.ts`:180-186), while `toRouteCandidates` accepts them ([`list-authorized-experts.ts`](../../src/platform/agents/list-authorized-experts.ts):39-48). **No function on main publishes a release.** The migration defines only guards, validators and `toi_control.entitle_tenant_service_v1`, which pins a registered version without publishing it (`20261120218000_experts_and_prompts.sql`:24-758, 909). Options: (a) chat serves only `published` releases. The supervisor then names an owner for a publication mechanism (for example `toi_control.publish_expert_release_v1` for `toi_control_plane`, gated on T-312's eval pass under F36), and the week-1 demo waits for it. (b) Allow `registered` on staging only, labelled. *Recommend (a)* for production, and record that the demo is blocked until the publication path exists. Option (b) needs an explicit ruling because it bypasses F36. A hand-run superuser `UPDATE` is not a §20.8 owner step.
- **D-6 `EvidencePackEntry.authority` for corpus chunks.** The field is required and shown to the composer ([`compose.ts`](../../src/platform/agents/compose.ts):50-57). `RetrievedChunk` has no authority field ([`search-corpus.ts`](../../src/platform/retrieval/search-corpus.ts):135-156), and #161 (closed) ruled that no authority column exists (`search-corpus.ts`:284-285). Options: (a) a documented interim constant; (b) make the field optional in compose (a Lane 2 change). *Recommend (a)*. The ruled value must be the lowest, non-elevating label, never one that presents a vendor manual or a note as company policy (`compose.ts`:55-56; plan §10.1). A test pins it until an authority column is added under a new packet or issue, which the ruling names.
- **D-7 Provider binding and secret names, scope, and absent-binding semantics.** `wrangler.jsonc` is protected, and secrets are §20.8 owner steps. The adapters need: a local box `baseUrl` plus Access `tokenId`/`tokenSecret`; a Workers AI `accountId` plus a REST `apiToken`, not an `AI` binding ([`adapters.ts`](../../src/platform/gateway/adapters.ts):157-181, 239-275); and Claude, DeepSeek and OpenRouter `apiKey` getters (`adapters.ts`:339-347, 492-502). Options for a missing secret: (a) the adapter is not registered, so the router skips it as `no_adapter`; (b) it is registered and returns `provider_denied` per call. *Recommend (a)*, as #297 asks ("absent binding → adapter absent"). Both options keep the clearance filter, so neither can fall back to a lower-clearance provider. Scope rules:
  - The Workers AI token is limited to Workers AI on one account, with no other permission. It lives on the request-serving app Worker.
  - The Access token pair is sent only to the box base URL.
  - Coordinate with #191, which also edits `wrangler.jsonc`.
- **D-8 Null meter, CircuitBook lifetime, tenant policy, per-user burst.**
  - `GatewayBundle.meter` is non-nullable (`deps.ts`:85), and `createProductionMeterPort` returns `null` when BUDGET_DB is unbound ([`ledger-sql.ts`](../../src/platform/budgets/ledger-sql.ts):163-172). *Recommend*: a null meter gives a null bundle, and the turn answers `unavailable` (`run-chat.ts`:248-262). Never use a no-op meter.
  - Keep the CircuitBook as a module singleton per isolate.
  - **Tenant policy.** `tenant_provider_policy` records tenant narrowing ([`20261113074600_provider_configuration.sql`](../../supabase/migrations/20261113074600_provider_configuration.sql):134-150). Its old read `tenant_provider_policy_v1()` was dropped in round 4, which defers the read to the non-exposed schema ([`20261120210000_provider_configuration_round4.sql`](../../supabase/migrations/20261120210000_provider_configuration_round4.sql):61-71). *Recommend*: the read is mandatory, owned by T-116 per D-1 (T-116:15, 28). It is per tenant, so it is a per-request value read with `context.organisationId`. A failed or absent read makes the turn `unavailable`. "Platform baseline only" is not an option, because it would ignore a tenant's narrowing.
  - **Tenant policy threading.** `run-chat.ts`:265-287 passes no `tenantPolicy`, although `ComposeInput.tenantPolicy` exists (`compose.ts`:98). PR-6a threads it.
  - **Per-user burst.** `reserve_v1` applies the per-user burst limit only when `p_user_id` is non-null ([`20261124120000_budget_reserve.sql`](../../supabase/migrations/20261124120000_budget_reserve.sql):204-213). The meter sends null unless `userIdForRun` is given ([`meter.ts`](../../src/platform/budgets/meter.ts):54, 61). *Recommend*: PR-5b/PR-6a pass a per-request `userIdForRun` resolver, because §12.3 M1 scope includes the burst limit (plan line 781).
  - **Accepted limitation (needs a ruling).** A burst-limit or concurrent-run-cap refusal reaches the employee as `unavailable`. Any reserve throw becomes `budget_authority_unavailable` ([`call.ts`](../../src/platform/gateway/call.ts):507-524), and `RefusalKey` has no rate or budget value ([`answer.ts`](../../src/contracts/answer.ts):39).
- **D-9 Run audit: store owner, ordering, coverage, commit input.** Main has only an in-memory `RunAuditStore`. The SQL store is deferred to T-104/#178 with no owner named ([`run-audit.ts`](../../src/platform/audit/run-audit.ts):93-97). No non-test caller sets `runAuditMeta` or `finalForRun`. Binding `runAudit` without meta refuses every call `misconfigured_call` before routing (`call.ts`:378-386; also `call.ts`:587-591 after success). That includes pass-2 verify calls, which `verifier-pass2.ts`:140-162 builds without meta, so every claim becomes `verifier_unavailable` (`verifier-pass2.ts`:164-169). The supervisor names the durable store's owner first; this packet never binds the in-memory store in production. The recommended rules:
  - **(a) Schedule.** Every gateway call in a run passes `finalForRun: false` (compose pass 1, `retry`, `pass2`, `pass2-cN`), and run-chat commits once after compose. Compose cannot know which call is last. The alternative, (b) compose marks only its last call final, risks `already_committed` → `audit_persist_failed` (`run-audit.ts`:84-86; `call.ts`:629-631).
  - **Ordering.** The audit commit must succeed **before** `chat_complete_run_v1` is called (`run-chat.ts`:312), or in the same transaction. A failed commit leaves the run uncompleted. Otherwise the resume branch would re-deliver the stored answer with `persisted: true` and no audit check (`run-chat.ts`:203-207), which conflicts with plan §9.4 `persistFinalAndAuditBeforeDelivery` and `run-audit.ts`:73-76.
  - **Zero-attempt runs.** These are no-evidence refusals, null-gateway runs and budget refusals (`run-chat.ts`:232-262). `commitRunResult` refuses an empty attempt list (`run-audit.ts`:81-83). The ruling picks either a commit with a refusal marker (a store change) or a recorded exemption. Plan §15.1 TOI-05 (line 914) asks for an audited refusal.
  - **Failed and ambiguous attempts.** The gateway writes audit rows only on its success path (`call.ts`:587-633), and `fail()` returns its attempts without writing them (`call.ts`:415-424). Run-chat therefore records `ComposeAudit.composeAttempts` (`compose.ts`:151) and the verify attempts before commit, so every spent reservation has a ledger row (plan §9.4 line 640).
  - **Commit input.** `commitRunResult` re-appends the attempts it is given (`run-audit.ts`:87-89). The in-memory store is idempotent on `attemptId` (`run-audit.ts`:113-115), and the ruling must require the same of the SQL store. It must also say whether run-chat calls `commitRunResult` with the full attempt list or a new commit-only helper in `src/platform/audit/` (Lane 2).
  - **F40 route decision.** `composeSkipped` and `verifierRoute` (`compose.ts`:152-153) have no field in `RunAttemptAudit` (`run-audit.ts`:28-39). The ruling decides where they are persisted.
- **D-10 Retrieval mode.** E1 is accepted ([ADR-0007](../decisions/0007-e1-embedding-clearance.md)), so TOI-016's "E1/E2 pending" blocker is stale. No gateway `embed` task exists ([`provider-route.ts`](../../src/contracts/provider-route.ts):28-29). *Recommend*: ship lexical-only, labelled `lexical_only`, and defer the query-embedding route to its own packet (a contract change).
- **D-11 `/chat` expert picker.** The picker is hardcoded `[]` (`src/app/(tenant)/chat/page.tsx`:40-42). This packet had deferred it to T-203, but T-203's slice #304 records the picker as blocked on #297, which is this packet. That makes the deferral circular. `ExpertGrant` has no label (`deps.ts`:55-60), and the page resolves tenancy through `readChatPageState` (`adapters.ts`:135-178), not through `ChatHttpDeps`. Options: (a) add PR-8, a page-side catalog factory that reuses PR-3a's catalog with the `readChatPageState` token and returns labelled grants; T-203 renders them; (b) T-203 builds it after PR-3a, and the demo uses a hand-built POST until then. *Recommend (a)*.
- **D-12 Bundle lifetime and async shape.** PR-5a reads configuration from Postgres asynchronously (the `health-config-db.ts`:115-160 pattern). But `chatGatewayBundle()` is called once, synchronously, inside `buildChatHttpDeps` (`adapters.ts`:198). `runDeps` returns a plain value (`http.ts`:56), and `GatewayBundle.config` is a value (`deps.ts`:77). Tenant policy and `userIdForRun` are also per request (D-8). Options: (a) `ChatHttpDeps.runDeps` becomes async; (b) a lazy per-isolate promise for platform configuration, awaited in `http.ts` before `runDeps`, plus per-request tenant policy; (c) a `gatewayFor(context)` async factory on `ChatHttpDeps`. *Recommend (b) or (c)*. The chosen slice (PR-6a) lists the port change in its Owns.
- **D-13 Retrieval narrowing to the expert.** `SearchCorpusCall.serviceKeys` empty means "the whole tenant corpus" (`search-corpus.ts`:85-88). `CorpusSearch.search` takes `serviceKey` but no collections (`deps.ts`:45-52). Plan §8.1 step 3 (line 427) loads the expert's approved collection bindings. `QueryPlanInput` accepts `collectionIds` ([`query-plan.ts`](../../src/platform/retrieval/query-plan.ts):37), and the client forwards `p_collection_ids` (`search-corpus.ts`:520). *Recommend*: the adapter always passes `serviceKeys: [serviceKey]` and refuses an empty list locally. Once D-3 supplies them, it also passes `collectionIds` from the resolved release's bindings. That widens the `CorpusSearch.search` input, a Lane 1 port change owned by PR-2.
- **D-14 M1 kill switches** (plan §17.1, line 974; #74). `toi_control.lifecycle_switches` covers expert and provider scopes ([`20261120214000_lifecycle_switches.sql`](../../supabase/migrations/20261120214000_lifecycle_switches.sql):67-79). `provider_switch_state_v1` is granted to `toi_gateway_config` (lines 253-273, 547-556; `20261126150000_provider_health_writer.sql`:86-96). Nothing under `src/` calls either switch read, and `list_authorized_experts_v1` does not join the switches. `lifecycle_switch_state_v1` is granted only to `toi_control_plane` (`lifecycle_switches.sql`:538-545). *Recommend*: PR-5b reads the provider switch per configured provider and leaves switched-off adapters out, the same as a missing binding. For the expert switch, PR-4's `load_expert_release_v1` returns nothing for a switched-off expert, and the turn is refused before the stream opens.

## Goal
A signed-in Company1 employee on `company1.terraoi.app` asks a question of a granted expert. They get either a verified, cited answer that was audited and persisted before delivery, or a typed refusal. Today `src/platform/chat/adapters.ts` wires `NOT_WIRED_CATALOG`, `NOT_WIRED_SEARCH` and a `null` gateway bundle (`adapters.ts`:185-211), so every turn is refused `expert_not_permitted` before the stream opens (`http.ts`:204-214; `adapters.ts`:32-38). This packet assembles existing pieces behind the existing seams and changes ports only where D-2, D-12 and D-13 say. It adds no new chain, clearance or verification behaviour. It does wire the existing pass-2 semantic verifier, which chat does not call today: `run-chat.ts`:278-286 passes no `semanticVerifier`, so compose records `not_configured` (`compose.ts`:451) and withholds every `requirement` claim (`compose.ts`:492-500). Every missing binding, secret, switch read or durable audit store makes the affected part absent, and the turn refuses cleanly.

## Owns (may edit)
- **PR-1 (Lane 1; ready after #295 and #322 merge; about 250 lines; unprotected).**
  - Extend `src/platform/chat/adapters.test.ts`, which #295 creates, covering `buildChatHttpDeps` and `chatHttpDepsForRequest` with the `recheck` dep from #322.
  - Correct the stale headers at `adapters.ts`:21-39 (`search_corpus_v1` is merged: [`database.types.ts`](../../src/contracts/database.types.ts):1561, `search-corpus.ts`:543) and at `experts.ts`:9-33.
  - Add an optional, test-only identity-ports parameter to `buildSessionReader` (`adapters.ts`:78-82) so the host-source test can run without SESSION_DB. No production behaviour changes.
  - PR body: `Consumes: #178 (T-104 chat code), #295, #322`. `Does not consume: T-116 builder, T-104 staging evidence`.
- **PR-2 (Lane 1; blocked on D-6, D-13 and #295; about 350 lines).**
  - New `src/platform/chat/search.ts` and test, with a `CorpusSearch` adapter (new, for example `createChatCorpusSearch`). It runs over `createSearchCorpusClient` (`search-corpus.ts`:543) and `createExactLookupClient` through `planCorpusQuery` (`query-plan.ts`:134).
  - The adapter is built inside `runDeps(context, accessToken)` so it captures the caller's token (`adapters.ts`:207-212). It replaces `chatSearch()` (`adapters.ts`:189-191).
  - The `CorpusSearch.search` input widens per D-13 (`deps.ts`:45-52).
  - In `run-chat.ts`:225-262, non-`ok` diagnostics (`backend_failure`, `index_unavailable`, `not_wired`) persist `unavailable/unavailable`, never `refused/no_evidence`, per ADR-0009 rule 2 ([0009](../decisions/0009-refusal-vocabulary.md):20-28).
- **PR-3a (Lane 1; blocked on D-2, D-4 and D-12; about 300 lines).** A registry-backed `ExpertCatalog` (new, for example `createChatExpertCatalog`) over `listAuthorizedExperts` (`list-authorized-experts.ts`:54-82), with the `http.ts`/`run-chat.ts`/`adapters.ts` catalog wiring per D-2.
- **PR-3b (Lane 2, `src/platform/agents/`; blocked on D-3 and PR-4; about 250 lines).** A CONFIG_DB reader (new, for example `src/platform/agents/expert-release-db.ts`) for `load_expert_release_v1`. It follows `health-config-db.ts`:115-160: `set local role toi_gateway_config`, a function call only, scrubbed errors. Its output feeds `resolveAuthorizedExpert` (`registry.ts`:135).
- **PR-3c (Lane 1; blocked on D-3, D-5, PR-3a and PR-3b; about 300 lines).**
  - Swap the definition source in `experts.ts` (`findExpert`, `instructionFor`, `composePolicy`: `experts.ts`:100-129) to PR-3b's reader.
  - `findExpert` and `resolveExpertAccess` become async and context-scoped, since `experts.ts`:163 calls `findExpert` synchronously today.
  - `PROVISIONAL_EXPERTS` and `provisionalCatalog` move to `chat-fixtures.ts` (test-only).
- **PR-4 (protected SQL; owner per D-1; blocked on D-1, D-3 and D-14; about 250 lines SQL plus pgTAP).**
  - One migration, `supabase/migrations/<UTC timestamp later than 20261126200000>_gateway_config_reads.sql`, with `gateway_config.load_gateway_configuration_v1()` (new), the tenant-policy read per D-8 (new), and `gateway_config.load_expert_release_v1(p_org uuid, p_expert_key text, p_expert_version text)` (new) per D-3 and D-14.
  - PR-4 states each function's full return signature, including how `collection_bindings` and the prompt body are returned.
  - All are SECURITY DEFINER with a pinned `search_path`, in the non-exposed `gateway_config` schema ([`20261126150000_provider_health_writer.sql`](../../supabase/migrations/20261126150000_provider_health_writer.sql):10-24).
  - In the creating transaction: `revoke execute … from public, anon, authenticated, service_role` by full signature, then `grant execute … to toi_gateway_config` only, with no table grants. FAQ-0010 (`docs/FAQ.md`:19-21) lists three roles; house practice adds `service_role`.
  - **pgTAP slot depends on D-1.** Under (a), extend T-116's `046_provider_configuration` (COORDINATION.md:134) or record a supervisor exception. Under (b), claim a new slot in the daily sync, for example `115`. Slot 105 is the highest in COORDINATION §6b on main (COORDINATION.md:146), and #190 proposes but does not claim 110 and 111.
  - `src/contracts/database.types.ts` changes only through the CI `database-types` artifact (FAQ-0009, `docs/FAQ.md`:23-25), never by hand. A function in the non-exposed `gateway_config` schema may produce no types change at all.
- **PR-5a (protected gateway; owner per D-1; blocked on D-1, D-8 and PR-4; about 300 lines).** A CONFIG_DB configuration repository in `src/platform/gateway/` (T-116:19). It produces a `GatewayConfiguration` through `parseGatewayConfiguration` ([`config.ts`](../../src/platform/gateway/config.ts):84) plus the per-tenant policy, over a reader following `health-config-db.ts`:115-160.
- **PR-5b (protected gateway; owner per D-1; blocked on D-1, D-7, D-8, D-12, D-14, PR-5a and the durable `RunAuditStore`; about 350 lines).**
  - `createProductionGatewayBundle(env)` (new) in `src/platform/gateway/`. It must live there, because `provider-boundary.test.ts`:82-95 flags adapter factories named anywhere else.
  - It assembles: PR-5a's configuration; adapters from secrets per D-7, minus switched-off providers per D-14; a `CircuitBook` ([`circuit.ts`](../../src/platform/gateway/circuit.ts):54); `createProductionMeterPort(env, …, { userIdForRun })`; and a durable `runAudit`.
  - It returns `null` if any part is absent or fails, including when no durable (non-in-memory) `RunAuditStore` is bound.
- **PR-6a (Lane 1; blocked on PR-5b and PR-7; about 250 lines).**
  - `chatGatewayBundle()` (`adapters.ts`:185-187) receives PR-5b's bundle by injection, through the D-12 seam (a `ChatHttpDeps`/`ChatRunDeps` port change).
  - `ChatEnv` (`adapters.ts`:41-44) widens to the binding names D-7 fixes.
  - Thread `tenantPolicy` (D-8) into `composeAnswer` (`run-chat.ts`:265-277) and a per-request `userIdForRun` into the meter.
- **PR-6b (Lane 1; blocked on PR-6a; about 200 lines).**
  - Wire `withDefaultSemanticVerifier(deps, meta)` ([`compose-deps.ts`](../../src/platform/agents/compose-deps.ts):52-58; today imported only by its own test) in `run-chat.ts`. The `meta` is built from the release's verify chain, `minVerifierTier` and limits (`verifier-pass2.ts`:101-115).
  - Send the run outcome and `ComposeAudit` (`compose.ts`:140-163) through `waitUntil` to one scrubbed structured log record. The record carries no secrets and no answer content. Today `http.ts`:223-230 discards the outcome, and nothing on the chat path logs.
- **PR-7 (`cross-lane`, partly protected; blocked on D-9, #308 and the durable `RunAuditStore` owner; about 300 lines).**
  - Thread `runAuditMeta` and `finalForRun` per D-9 through `src/platform/agents/compose.ts`, `src/platform/agents/compose-deps.ts`, `src/platform/gateway/verifier-pass2.ts` (`CreateSemanticVerifierInput`; protected, CODEOWNERS:12) and `src/platform/chat/run-chat.ts`.
  - Add `runAudit` to `GatewayBundle` (`deps.ts`:76-86).
  - Implement the D-9 commit ordering, the zero-attempt rule and the failed-attempt rule.
- **PR-8 (Lane 1; per D-11(a); blocked on D-11 and PR-3a; about 150 lines).** A page-side catalog factory that uses the `readChatPageState` token and returns labelled granted experts, for T-203 to render.
- `*.test.ts` beside each file above.

## Must not edit
- `src/contracts/`. Any change, including `TaskClass` `embed`, needs an ADR PR (COORDINATION.md:37). The one exception is `database.types.ts`, regenerated per COORDINATION.md:40 and FAQ-0009.
- Merged migrations.
- Chain-walking and clearance logic in `src/platform/gateway/route.ts` and `call.ts`.
- `src/platform/identity/` and `src/platform/tenancy/`. D-4 belongs to their owners.
- `wrangler.jsonc` and any secret value (owner, §20.8; T-004:6).
- The `src/app/(tenant)/chat/page.tsx` picker rendering (T-203).
- `workers/` and `localbox/`.
- No service-role key on the app Worker (ADR-0011). No provider factory named outside `src/platform/gateway/`. Never bind `createInMemoryRunAuditStore` in production.

## Contract
- **Entry.** `POST` → `handleChatPost(request, chatHttpDepsForRequest())` ([`route.ts`](../../src/app/api/chat/route.ts):1-16) → `chatRequest`. The order is Origin, content-type, size, envelope, `session()`, expert pre-flight, then `runDeps` (`http.ts`:142-234).
- **Tenancy.** `TenantContext` comes only from `buildSessionReader`. That reader:
  - takes the host from `request.url` and the session from `SESSION_DB`;
  - unseals the token with `SESSION_TOKEN_KEY`;
  - calls `resolveTenantContext` (`adapters.ts`:78-123).

  The envelope rejects tenant, user, role, host and model keys ([`envelope.ts`](../../src/platform/chat/envelope.ts):16-53). Every user-token read goes through `withTenantRpc` ([`tenant-rpc.ts`](../../src/platform/tenancy/tenant-rpc.ts):174-200), which injects `p_organisation_id` from context and refuses a null token. A privileged CONFIG_DB read is called only after the user-token grant read, with arguments from that grant (D-3).
- **Ports.**
  - `ChatRunDeps` ([`run-chat.ts`](../../src/platform/chat/run-chat.ts):40-50) gains `recheck` when #322 merges, and changes per D-12.
  - `CorpusSearch` (`deps.ts`:45-52) widens per D-13. `RetrievalOutcome` (`deps.ts`:35-43) is kept.
  - `GatewayBundle` (`deps.ts`:76-86) gains `runAudit` in PR-7 and may change per D-12.
  - `ChatHttpDeps` (`http.ts`:52-61) changes per D-2 and D-12.
  - No other port changes.
- **Delivery.** The SSE transport refuses an answer frame that has claims and lacks `persisted: true` ([`stream.ts`](../../src/platform/chat/stream.ts):62). The audit commit succeeds first (D-9). The answer is then persisted through `chat_complete_run_v1` before delivery (`run-chat.ts`:312-334). Plan §9.3 and §9.4 allow only progress frames until then.
- **Gateway.**
  - Every model call goes through `callModelGateway`, with clearance from `effectiveClearance(config, tenantPolicy)` (`config.ts`:94-99). `tenantPolicy` is always supplied (D-8).
  - The meter reserves before each attempt and fails closed with `budget_authority_unavailable` (`call.ts`:507-524).
  - `finalForRun` defaults to true. A non-final call only appends attempts on success (`call.ts`:92-105, 587-633).
  - A failed attempt is reconciled `released`, or `ambiguous` when possibly billed (`call.ts`:650-667).
- **Data class.** Compose computes the answer class with `maxDataClass` ([`data-class.ts`](../../src/contracts/data-class.ts):28) at `compose.ts`:292-295.
- **Budget.** `reserve_v1` raises `budget account unavailable` when there is no `budget_accounts` row (`20261124120000_budget_reserve.sql`:164-170). `ensure_account_v1` ceilings are a Company1 input (§20.8).
- **Search.** Lexical-only per D-10. `search_corpus_v1` labels the result `lexical_only` when no embedding is sent ([`20261120211000_search_corpus.sql`](../../supabase/migrations/20261120211000_search_corpus.sql):50, 395). Retrieval is narrowed per D-13.
- **Owed, not decided:** D-0 to D-14 above.

## Acceptance tests (write first)
Security claims use the loopback harness: 127.0.0.1, `listen(0)`, one listener per provider base URL (COORDINATION.md:107). Fixtures come from `chat-fixtures.ts`: `contextFor` (:51), `RecordingStore` (:161), `searchReturning` (:252) and `gatewayBundle` (:279).

**PR-1 (characterises today's fail-closed root)**
- [ ] positive: `buildChatHttpDeps({})` builds without throwing, and `runDeps(ctx, null)` yields a store that returns `not_configured` with nothing dialled (`store.ts`:210-228)
- [ ] negative: with every binding absent, a well-formed POST is refused before the stream opens, and no model, search or store request reaches any loopback listener
- [ ] negative: a body carrying `organisationId`, `userId`, `role`, `host` or `model` gets a 400 (`envelope.ts`:33-53)
- [ ] negative: through `buildSessionReader` with injected identity ports, the resolved host comes from `request.url` and never from `x-toi-routed-host` or the body

**PR-2 (search)**
- [ ] positive: a lexical hit maps to `RetrievalOutcome` with `mode: 'lexical_only'`, `corpusGenerations` from `indexGeneration`, each pack's `dataClass` carried unchanged, and `authority` equal to the D-6 value
- [ ] positive: the RPC request carries the caller's own token and `p_organisation_id` from `TenantContext`, never a service-role key, and dials `<root>/rest/v1`
- [ ] negative (other tenant): a company2 context with company1's question returns no company1 chunk, and a forged `p_organisation_id` cannot be supplied
- [ ] negative (other project): a `projectId` outside `context.permittedProjectIds` returns no pack from that project
- [ ] negative (other service or collection, D-13): a chunk with another `service_key`, or in an unbound collection of the same service, is never returned or composed over. A call with empty `serviceKeys` is refused locally.
- [ ] negative (deactivated member, unit level): a `tenancy` or `unauthenticated` refusal from `search_corpus_v1` maps to a closed non-`ok` `RetrievalDiagnostics` with zero packs
- [ ] failure: `backend_failure`, `index_unavailable` and the hard plan refusals (`tenancy`, `scope_claim`, `unauthenticated`: `query-plan.ts`:106-132) each map to a closed `RetrievalDiagnostics` value, never to an empty `ok`. In `runChat`, each persists `unavailable/unavailable`, never `refused/no_evidence`.

**PR-3a/3b/3c (catalog and definitions)**
- [ ] positive: a granted, `published` expert resolves through `resolveAuthorizedExpert`, with the definition, compose policy and instruction from the D-3 source, not `PROVISIONAL_EXPERTS`
- [ ] negative (expert not granted): a key absent from `list_authorized_experts_v1` gets 403 `expert_not_permitted` before the stream opens. The same happens inside `runChat` if the grant disappears between the two reads. In both cases the injected CONFIG_DB `openSql` is called zero times.
- [ ] negative (other tenant): company1's enabled expert is refused for a company2 session on the company2 host, and the loader's org argument equals `context.organisationId` even when the body or headers carry another org
- [ ] negative (deactivated member): `set_tenant_scope` raises 28000, and the catalog yields zero grants (a refusal, not an error)
- [ ] negative: a `registered` release is refused per D-5. A `withdrawn` release is always refused, and a grant pinned to a withdrawn v1 while v2 is published is never served v2. A service outside `permittedServiceKeys` is refused `out_of_scope`. An expert switched off (D-14) is refused before the stream opens.
- [ ] negative: the member-token response never contains `model_chains`, `collection_bindings` or a prompt body (`list-authorized-experts.ts`:95-107)

**PR-4 (SQL, pgTAP)**
- [ ] positive (pgTAP): as `toi_gateway_config`, each new function returns exactly the declared column names and types
- [ ] positive (Vitest): a fixture row of exactly that shape is accepted by `parseGatewayConfiguration` and by `parseExpertDefinitionRow(row, collectionBindings)` (`registry.ts`:91-94)
- [ ] negative: `has_function_privilege` is false for `public`, `anon`, `authenticated` and `service_role` on every new function, and `toi_gateway_config` has no table SELECT
- [ ] negative (other tenant): `load_expert_release_v1(company2, key, version)` never returns company1's binding or `collection_bindings`. An expert not enabled for the org, a version other than the pinned one, or a switched-off expert returns nothing.
- [ ] failure: a malformed provider row makes the loader raise, never return a partial configuration

**PR-5a/5b (gateway bundle)**
- [ ] positive: with every binding faked, the bundle passes the existing gateway tests unchanged
- [ ] negative (binding missing): with any one provider secret removed, that adapter is absent (`adapters.has(k) === false`). A `client_confidential` request then leaves zero requests on the DeepSeek, OpenRouter and Workers AI listeners. A `restricted` request with the local box absent is `unavailable` with zero cloud requests, never routed to a lower-clearance or different provider.
- [ ] negative (switch): a provider switched off via `provider_switch_state_v1` gets zero requests on its listener
- [ ] negative (tenant policy): with a `tenant_provider_policy` row that excludes `claude` for `client_confidential`, a `client_confidential` turn sends zero requests to the Claude listener
- [ ] negative (secret scope): the Access headers never reach a cloud listener, and the Workers AI token never reaches the box listener
- [ ] negative (burst): a reservation by the same user beyond `burst_per_user` is refused, and nothing is dialled
- [ ] failure (null meter): BUDGET_DB unbound → `createProductionMeterPort` returns `null` → the bundle is `null`. CONFIG_DB unbound, a read error, a failed tenant-policy read, or no durable `runAudit` → `null`. Never a default chain, an in-memory ceiling or `createInMemoryRunAuditStore`.
- [ ] failure: no secret, connection string or `postgres://` URL appears in an error or log line

**PR-6a/6b (chat swap, end to end through `handleChatPost`)**
- [ ] positive: a granted expert with evidence produces progress frames, then one answer frame with `persisted: true` whose claims cite only retrieved chunk ids, and `audit.semanticVerification === 'ran'`
- [ ] negative (unverified text): before the persisted answer frame, the stream contains only typed progress frames, and no compose or verify output text appears in any frame. A pass-1-rejected claim never reaches the stream.
- [ ] negative (data class propagation): a pack containing one `client_confidential` chunk makes every gateway call's `dataClass` `client_confidential`, and the persisted answer's `data_class` is the maximum of its inputs (`maxDataClass`, applied at `compose.ts`:292-295)
- [ ] negative: every model call goes through `callModelGateway` (a loopback listener receives nothing the gateway did not reserve for), and no provider or model name appears in any frame
- [ ] negative (deactivated member, end to end): a suspended membership gets 403 `membership_not_active` before the stream opens (`http.ts`:68, 197-201), with zero search, store or model requests. A suspension between session and search ends with no answer claims, and no row is written through a bypass.
- [ ] failure (provider down): when every listener on the chain returns 503 or times out, the chain advances and ends `unavailable`. Each reservation reconciles `released`, or `ambiguous` if possibly billed (`call.ts`:650-667).
- [ ] failure (binding missing): a `null` bundle with evidence gives the `unavailable` template with nothing dialled (`run-chat.ts`:248-262)
- [ ] failure (observability): a `budget_authority_unavailable` turn emits exactly one log record with the reason and no secrets or answer content

**PR-7 (run audit)**
- [ ] positive: in a run with compose, `retry`, `pass2` and `pass2-cN` calls, every gateway call carries `runAuditMeta` with `finalForRun: false`. Exactly one commit follows, before `chat_complete_run_v1` and the answer frame. Each attempt is recorded exactly once.
- [ ] failure: with a failing audit commit (`createInMemoryRunAuditStore({ failCommit: true })`), the first request delivers no claims, `chat_complete_run_v1` is not called, and the reservation is kept. A resubmit with the same `idempotencyKey` and `conversationId` still delivers no claims and no stored answer text.
- [ ] failure: an all-503 chain leaves one ledger row per spent reservation
- [ ] failure: a no-evidence refusal produces a committed audit, or the D-9 ruled alternative
- [ ] failure: a missing `runAuditMeta` with `runAudit` bound is `misconfigured_call` (`call.ts`:378-386), and nothing is delivered

**PR-8 (picker factory, if D-11(a))**
- [ ] positive: the factory returns only granted, published experts with labels for the `readChatPageState` context
- [ ] negative: a company2 page context lists none of company1's experts, and no `collection_bindings` or `model_chains` reach the page

## Done evidence
`pnpm verify`. For PR-4, `pnpm db:test` (the CI `database` job, FAQ-0009). Each PR pastes its loopback-harness output.

Staging is the week-1 demo target (plan §20.3, line 1165) and the TOI-05 exit evidence (§15.1, line 914). Precondition: a published source version in a company1 collection bound to the expert (T-112/T-113/T-315), with its id pasted.
1. As `owner1@company1.test` on `company1-staging.terraoi.app`, one question to a granted expert returns a verified cited answer or a typed refusal. Use the `/chat` UI if D-11(a)/PR-8 and T-203 have landed; otherwise record that the demo used a hand-built POST. Paste the persisted run (`chat_get_run_v1`), the reservation and reconcile rows, the tier sequence and `retrieval_mode`. The durable audit commit is pasted here only once the D-9 SQL store is live. Until then, this packet's status names that dependency.
2. Company2 isolation: on `company2-staging.terraoi.app`, a company2 user asking the same question sees no company1 evidence. Posting company1's `conversationId` is refused. Company1's expert key is refused unless company2 is entitled to it.
3. No provider or model name appears in the employee UI.

If an owner step or the SQL audit store is outstanding, the packet stays "code complete; staging evidence owed" and names the step (COORDINATION.md:101-107).

**Human steps (§20.8, owner; agents never perform them, T-004:6).** In this order:
1. Staging DNS and routes for `company1-staging`/`company2-staging` (T-004:18).
2. SESSION_DB login IN ROLE `toi_session_worker`, its Hyperdrive config and binding, and `SESSION_TOKEN_KEY` (T-004:29).
3. CONFIG_DB login IN ROLE `toi_gateway_config`, plus its Hyperdrive config and `env.staging` binding (T-004:11).
4. BUDGET_DB login, Hyperdrive config and binding (T-004:28; `docs/runbooks/budget-ledger-hyperdrive.md`).
5. Provider secrets per D-7. The Workers AI token is scoped to Workers AI on one account. Claude key: T-004:33.
6. Company1 collections and the published corpus.
7. `entitle_tenant_service_v1` for both tenants, with `p_collection_bindings` naming existing collections. This is `toi_control_plane` only (`20261120218000_experts_and_prompts.sql`:758-765, 1046-1049).
8. `ensure_account_v1` ceilings for company1 and company2.
9. Publishing an expert release through the D-5 mechanism, once it exists.

## Out of scope
- The query-embedding route and hybrid vector lane (D-10; a contract change)
- Condensation (`condenseQuery`, F17 history)
- Rendering the `/chat` picker (T-203). The data factory is PR-8 per D-11.
- The AI SDK `useChat` transport (the original T-104b, D-0)
- Building the SQL `RunAuditStore` itself. It is a **hard dependency** of PR-5b and PR-7, with its owner named per D-9.
- Building the expert publication function. It is a **hard dependency** of the demo, with its owner named per D-5.
- Populating `permittedServiceKeys` (the D-4 owner)
- A production health-check cron (`bundle.ts`:40, OWNER/T-004)
- Free-allowance wiring
- Ceiling values (Company1 input)
