# T-311 UAV and GPR expert definitions v1, prompt registry, `routeExpert` (F29)

Lane: 2 · Week: 3 · Protected: yes (`supabase/migrations/`; `src/platform/gateway/` only if chain config lands here) · Depends on: T-111 (merged), T-115 (a–d merged as #31/#53/#56/#58), T-114 (merged as #160 and #162), T-104 (merged as #178), T-312 (same week: F36 publication needs a passing run; in progress, wyu610) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; open: none; PR-4b #334, #342, #391 and #406 merged; work before the wyu610 period also by wyuinline) — **PR-1 SQL** [#221](https://github.com/TerraOI/TerraOI/pull/221). **PR-2** `routeExpert` [#239](https://github.com/TerraOI/TerraOI/pull/239). **PR-3** [#279](https://github.com/TerraOI/TerraOI/pull/279): default gateway `classify` port. Staging evidence owed (T-004 §20.8).
Decided (rulings below): [#6](https://github.com/TerraOI/TerraOI/issues/6) (pin decided; Company1's `client_confidential` half open), [#45](https://github.com/TerraOI/TerraOI/issues/45), [#41](https://github.com/TerraOI/TerraOI/issues/41) (`create_collection_v1`, which binds a collection to a service)
Plan refs: §5.2, §10.1 (M1 routing), §10.2, §10.3, §6.1 (Services + Prompt registry), §12.4 (per-task chains), §16; F29, F07 (F31/F36 boundary)

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Keys** ([#83](https://github.com/TerraOI/TerraOI/issues/83)): `routeExpert` returns an **expert key** (`uav-expert`, `gpr-expert`) plus the **service key** that authorized it (`uav-compliance`, `gpr`); never suggest a service key as an expert.
- **Refusals** ([#97](https://github.com/TerraOI/TerraOI/issues/97)): four `refusalTemplates` (`no_evidence`, `insufficient_support`, `out_of_scope`, `unavailable`) for both experts; the router's out-of-scope result selects `out_of_scope`, whose copy never names a service the tenant lacks.
- **For the packet that wires `routeExpert` into a chat run** ([#808](https://github.com/TerraOI/TerraOI/pull/808) review N1, 2026-12-23): `route-classify.ts` passes no `runAuditMeta` today, so once `runAudit` is bound the gateway refuses its call as `misconfigured_call` and routing always falls through to the keyword rules. Add the run's `runAuditMeta` to the classifier's deps and to the call. `condenseQuery` has the same gap ([T-216](./T-216-condense-exact-lookup.md)).
- **Services tables** ([#193 ruling](https://github.com/TerraOI/TerraOI/pull/193#issuecomment-6986200996), E3, 2026-11-18): confirmed — this packet owns `service_definitions`, `expert_definitions`, `tenant_services` and `tenant_experts` (plan §6.1), answering the "no owning packet" assumption below. It also ships one `security definer` function that entitles a tenant to a service and its experts, granted `EXECUTE` only to `toi_control_plane` (ADR-0012), which T-304's provisioning script calls; no request role writes these tables.

- **Server-path expert release read, D-3** ([#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735), 2026-12-03; FAQ-0021): this packet owns T-117 PR-4b, `gateway_config.load_expert_release_v1(p_organisation_id, p_expert_key, p_expert_version)`, as its own migration with pgTAP extending `075`, exactly as FAQ-0021 specifies. It re-derives entitlement inside the function, returns at most one `published` row carrying the stored `organisation_id`, and is executable only by `toi_gateway_config` with no table grants. Its pgTAP covers: 42501 for each request role and for `service_role`; no table SELECT for `toi_gateway_config`; zero rows for another org, a disabled service, a disabled binding, a wrong version, `registered`, `withdrawn`, an unpublished or retired prompt, a switched-off expert, and a suspended org; one positive case; and the stored-org assertion. Follow-up for this packet: [#330](https://github.com/TerraOI/TerraOI/issues/330) (column-level revoke of `tenant_experts.collection_bindings`). The owner handed this packet over to wyu610 on 2026-12-03.

## Goal
The pilot experts stop being configuration in somebody's head: a **UAV document expert** and a **GPR
knowledge expert** v1, each an immutable `ExpertDefinition` with its own chains, limits, refusal
templates and `minVerifierTier`, resolved from a **prompt registry** where bodies are versioned and hashed
rather than inlined — plus F29 `routeExpert`, so Auto mode can suggest one expert with a confidence,
across only the experts this employee may use.

## Owns (may edit)
- `src/platform/agents/route-expert.ts` (F29) and `src/platform/agents/registry.ts` (expert resolution and
  the immutable-version read every run uses), with `src/platform/agents/*.test.ts`
- one migration `supabase/migrations/YYYYMMDDHHMMSS_experts_and_prompts.sql`: `prompt_templates`,
  `expert_definitions`, `tenant_services`, `tenant_experts` per §6.1, with the v1 rows and their prompt
  versions — timestamp agreed in the daily sync; merged migrations are never edited
- `supabase/tests/database/075_experts_and_prompts.test.sql`
- `src/platform/gateway/` **only** for `route`-class chain wiring, and only if #45 assigns provider
  configuration to this packet

## Must not edit
`src/contracts/` — [`ExpertDefinition`](../../src/contracts/expert-definition.ts) and
[`ProgressEvent`](../../src/contracts/chat.ts) are merged and a change needs an ADR; `src/platform/chat/`
(Lane 1 renders the `routing` event, [T-203](./T-203-chat-ux.md)); `src/platform/retrieval/` beyond passing
the scope it is given; merged migrations; no prompt body holding client data (AGENTS.md §4.7).

## Contract
[`ExpertDefinition`](../../src/contracts/expert-definition.ts) as merged: `promptTemplateRef` (id + version,
never an inline body), per-task `modelChains` validated against
[`DEFAULT_TASK_CHAIN_ORDER`](../../src/contracts/provider-route.ts) for **that** task, `limits`,
`clarificationPolicy`, three `refusalTemplates`, `minVerifierTier`, and a pinned `embeddingIndexKey`;
`verify` starts at **Claude** (#9) and dropping an entry is not reordering. F29 returns one `expertKey` plus
a confidence into the `routing` event, and §11's line is the rule: it cannot return an expert outside the
list, below the threshold the UI asks the employee, and the employee's explicit pick always wins (§10.1).
The authorized list is `TenantContext.permittedServiceKeys`
([`tenant-context.ts`](../../src/contracts/tenant-context.ts)) — today an **input** to
`resolveTenantContext` ([`resolve-tenant-context.ts:33`](../../src/platform/tenancy/resolve-tenant-context.ts))
with no registry behind it, which is what these tables supply
([docs/contracts/model-chain.md](../../docs/contracts/model-chain.md)).
**Assumed, decisions owed:** §6.1's `service_definitions` / `expert_definitions` / `tenant_services` /
`tenant_experts` have **no owning packet** — the same class of gap as #45 and #41 — so this packet assumes it
creates them in one migration and asks the supervisor to confirm that scope; `embeddingIndexKey` names the
generation #6 decided for the engineering half, with no client collection bound past `internal` until
Company1 answers; and `evaluationSetVersion` names a set only [T-312](./T-312-eval-harness.md) can score, so
**v1 is registered here, not published** — F36 refuses publication without a passing run.

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and the line of its label. `A/` is `src/platform/agents/`.
pgTAP runs only in CI's `database` job and Vitest in its `verify` job, both green on main `8b47f449`
([run 51223772264](https://github.com/TerraOI/TerraOI/actions/runs/51223772264)).
A box left open is not yet proven in full.

- [x] positive: `supabase/tests/database/075_experts_and_prompts.test.sql` — both v1 definitions parse, each
      chain is a subsequence of its own task order, `verify` starts at Claude, and each prompt row stores a
      body hash, an owner and a status —
      075 `18` `:227`, `19` `:236` (hash, owner, status), `22` `:261` (verify starts at Claude), `24` `:280`
      (subsequence); the two rows parse against the contract `A/registry.test.ts:113`
- [x] positive: `src/platform/agents/route-expert.test.ts` — a UAV-worded question suggests `uav-compliance`
      and a GPR field-setup question suggests `gpr`, each with a confidence; below the threshold the result is
      "ask the employee" and no retrieval ran —
      `A/route-expert.test.ts:12` (UAV), `:32` (GPR), `:51` (below the threshold); routing loads no retrieval module
      `A/route-boundary.test.ts:112`. No chat run calls `routeExpert` yet; whoever wires it proves that the run asks
- [x] positive: routing uses the `route` chain (no Claude in that order) and records which provider answered,
      or that keyword rules routed —
      `A/route-classify.test.ts:69` (task `route`, provider recorded), `:158` (`via: route_model` with the
      provider), `A/route-expert.test.ts:63` (`via: keywords`); no Claude in a route chain 075 `23` `:271`,
      `34` `:412`
- [x] negative: `routeExpert` never returns an expert outside the list it was given — a forged `expertKey` is
      refused and a service the tenant has not enabled is not a candidate (no hidden-service enumeration,
      §8.1); another tenant's `tenant_experts` row never resolves here, and a `suspended` membership resolves
      no expert at all —
      `A/route-expert.test.ts:98`, `:125` (forged key refused), `:153`; `A/route-classify.test.ts:139`;
      `A/registry.test.ts:229` (other tenant's row, unentitled service); 075 `66` `:967`, `67` `:969`, `68`
      `:974`, `69` `:977` (suspended), `97` `:1321`
- [x] negative: on insert, a definition is refused when its chain reorders that task's order, its
      `minVerifierTier` is below what its `riskClass` allows, or its `promptTemplateRef` points at a draft
      prompt; a tenant override touches vocabulary and style only and cannot widen bindings or lower clearance —
      075 `33` `:402`, `48` `:610` (reorder), `36` `:433`, `37` `:443` (tier), `41` `:497` (draft prompt), `59`
      `:833`, `60` `:855`, `61` `:866`, `62` `:877` (override)
- [x] failure: no cleared, healthy `route` provider → keyword rules or an explicit question, never a silent
      guess, with the fallback recorded; a published prompt cannot be edited in place, and a run naming a
      withdrawn expert version is refused rather than quietly using the newest —
      `A/route-classify.test.ts:96`, `:108`, `:184`, `A/route-expert.test.ts:63`, `:164`, `:186` (keywords
      or a question, `via` recorded); 075 `42` `:508`, `43` `:518` (published prompt); `A/registry.test.ts:247`,
      075 `58` `:809`, `100` `:1352` (withdrawn version)

## Done evidence
`pnpm verify`; `pnpm db:test` for the registry (CI `database` job — no Docker here); staging: ask one
UAV-worded and one GPR-worded question in **Auto** and capture the two `routing` frames (expertKey +
confidence), override the suggestion manually and show the employee's pick is what ran, and show the same
expert list on the company2 host suggests nothing.

## Out of scope
Publishing an expert version (F36, T-312's gate), the harness and case sets (T-312/T-315), Auto running
two experts or any cross-expert coordinator (§10.1, §15.0), read tools (`toolKeys` stays empty in M1:
TOI-07/TOI-10 deferred), drafts and actions (F25/F26), UAV operational truth and the C0 domain gate
(§10.2, §20.5 "Domain: none"), and the provider configuration tables (#45 decides).
