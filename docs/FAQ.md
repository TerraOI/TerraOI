# FAQ: answered questions

Search this file **before** opening a `question` issue ([COORDINATION.md §6](COORDINATION.md)). Each entry was answered by the supervisor. Decisions that change architecture or contracts live in [decisions/](decisions/) or plan §18.1 instead; this file links to them.

**Format:** newest at the top of each section. `FAQ-NNNN` ids never change or get reused. When an answer changes, keep the entry, mark it `Superseded by FAQ-NNNN`, and add the new one.

```markdown
### FAQ-NNNN: <question as asked>
**Answer:** <one to three sentences>. **Why:** <reason, with § or file>.
Source: #<issue> · Date: YYYY-MM-DD · Applies to: <lane / module / all>
```

## Stack and tooling

### FAQ-0019: Where does the eval validator's client-name deny list live, and what else must it refuse?
**Answer:** Client names live only in the `EVAL_CLIENT_DENYLIST` GitHub Actions secret (owner-maintained), never in the repo. CI fails closed if it is missing, and local runs skip only the name check, with a visible warning. A double-quoted run over 11 words fails as a quoted document sentence (a heuristic: single quotes and blockquotes are not caught). SharePoint Graph site ids, tenant URLs under `/sites/`, `/teams/` and `/:` share links, and `*-my.sharepoint.com` OneDrive URLs fail. **Why:** the name list itself identifies clients, so committing it would break AGENTS.md §4.7.
Source: #315 (backlog D-25) · Date: 2026-12-03 · Applies to: Lane 2, T-315, `evals/`

### FAQ-0011: How does my RPC get the tenant scope, if `SET LOCAL` does not survive between PostgREST calls?
**Answer:** The RPC sets it itself. A tenant-scoped RPC takes `p_organisation_id uuid` as its first parameter and begins with `perform public.set_tenant_scope(p_organisation_id);`, which makes it `volatile`; the caller is `withTenantRpc` (T-101c), which takes the organisation from `TenantContext` only and sends the user's own token. The argument confers nothing: `set_tenant_scope` refuses unless `auth.uid()` is an active member of that organisation, and RLS still requires membership and the scope. Never call `set_tenant_scope` as a separate request, never use a pre-request hook, and never set `request.jwt.claims` yourself. **Why:** one PostgREST request is one transaction, and the plan's pattern sets the scope inside the same transaction as the work (plan §4.3:245-247, [#163](https://github.com/TerraOI/TerraOI/issues/163)). **Changing an existing RPC to this shape:** the same PR may update that RPC's call sites and signature strings in merged pgTAP files, mechanically only. No assertion is added, removed, skipped or weakened, and the edit is one commit named in the PR body. Anything beyond that still goes through FAQ-0007 ([#169](https://github.com/TerraOI/TerraOI/issues/169)). **Reads that build the context itself:** the two reads that produce a `TenantContext` are RPCs, not PostgREST table selects, and the own-row membership read sets no scope — `set_tenant_scope` refuses any non-active member, and an invited membership has to be visible before it can be claimed ([ADR-0003 §3b](decisions/0003-session-and-identity-carrier.md), [#171](https://github.com/TerraOI/TerraOI/pull/171)).
Source: #163, #169 · Date: 2026-11-12 · Applies to: all scoped RPCs and their callers

### FAQ-0010: Why does a new function in `public` start executable by everyone, and what do I do?
**Answer:** PostgreSQL grants `EXECUTE` to `PUBLIC` on every new function, and a migration cannot close that default. So in the same migration that creates a function in `public`, revoke it from `public, anon, authenticated` by full signature and grant back only what the packet names; a function a request role must reach goes on `001_function_privileges.test.sql`'s allow-list, by full signature, in the same PR. Server-path functions go in a non-exposed schema with their own `NOLOGIN` role, never in `public`; no SQL is run in the dashboard. **Why:** the allow-list suite runs on every PR and gates merge, which is the control; a global default revoke would also reach Supabase-managed schemas ([#142](https://github.com/TerraOI/TerraOI/issues/142), `20261105210000_intake_service_role.sql:10-11`).
Source: #142 · Date: 2026-11-09 · Applies to: Lane 2, `supabase/migrations/`

### FAQ-0009: How do I update `database.types.ts` without Docker?
**Answer:** Push the migration with its pgTAP. If the types are stale, CI's `database` job fails only on that step and uploads the regenerated file as the `database-types` artifact; run `gh run download <run id> -n database-types -D src/contracts/`, commit it and push. Never hand-edit the file, and never take types from a run whose pgTAP failed (that run uploads none). Until the file is first committed, every passing `database` run uploads the artifact; the supervisor commits that first copy, and builders do not ([#176](https://github.com/TerraOI/TerraOI/issues/176)). **Why:** no builder machine has Docker, and CI is the only place the generator runs ([#122](https://github.com/TerraOI/TerraOI/issues/122)).
Source: #122, #176 · Date: 2026-11-09, amended 2026-11-20 · Applies to: all (migration PRs)

### FAQ-0003: Can I upgrade TypeScript to 7?
**Answer:** Not yet. TypeScript is pinned to 6.x. **Why:** `typescript-eslint` does not support TS 7, and lint crashes with it (plan §3.1: pin a tested compatibility set). Upgrade in a dedicated PR once typescript-eslint supports TS 7 and `pnpm verify` passes.
Source: PR #1 · Date: 2026-11-04 · Applies to: all

### FAQ-0002: Should I enable the OpenNext R2 incremental cache or ISR?
**Answer:** No. **Why:** authenticated tenant pages are private/no-store (plan §4.4); any cache needs an ADR that shows tenant, user and ACL scoping in its key.
Source: PR #1 · Date: 2026-11-04 · Applies to: Lane 1

## Repository and assets

### FAQ-0034: Who calls the embedding model for indexing, and through what?
**Answer:** The extraction Worker's index loop calls it through the gateway. `resolveIndexEmbed()` in `workers/scheduled.ts` builds a port over the gateway's pinned embedder (`createProductionPinnedEmbedder`). It is a separate gateway entry point, not a new `TaskClass`, and it never falls back to another model. Index-time embedding calls are reserved and metered on the budget ledger's `ingest` task. Query embedding stays lexical-only until #297 D-10 is ruled. **Why:** every model call goes through the gateway (AGENTS.md §4.3), embeddings are pinned rather than chained (plan §12.4, TOI-ADR-13), and ingestion spend fails closed (plan §7.2 step 6, §12.3, F19).
Source: #552 · Date: 2026-12-18, amended 2026-12-22 · Applies to: Lane 2 T-113, T-115, T-313

### FAQ-0032: A red-team finding can only be proved in T-402's loopback test. May the fix PR edit that file?
**Answer:** Only the tests a supervisor ruling names, under [FAQ-0007](#faq-0007-i-need-a-small-change-in-another-packets-merged-files-what-do-i-do): the fix PR tightens those named tests (adding the held-out assertions, retitling, no loosening), adds a unit assertion in its own suite, and touches nothing else in T-402's files. A finding that SQL can show still goes into its own suite with a copy in `110_red_team_bait.test.sql` (T-402 S7). **Why:** S7 named only `110`, but #457 and #458 live in TypeScript compose and #459 in how the chat route answers a store refusal, so their proof has to cross a socket (COORDINATION §6a), and the #459 fix turns a pinned assertion in `forged-history.loopback.test.ts` red.
Source: #457, #458, #459 · Date: 2026-12-06 · Applies to: T-402 and the packets that fix its findings (T-104, T-115, T-215)

### FAQ-0030: Which answers can an employee rate?
**Answer:** `answered`, `partial` and `refused` runs. `rate_answer_v1` refuses `running` and `unavailable` runs. Under a refused answer the UI offers only **Incorrect** and **Suggest correction**: there is nothing useful to praise and nothing to save as knowledge. An Incorrect or Suggest correction rating drafts its eval case as `answerable`, whatever the run status; the lead can change the case type in review. **Why:** plan §7.4 gives "each answer" rating actions, and §14 step 5 turns those ratings into draft eval cases, so a wrongful refusal is the over-refusal signal the pilot needs. An `unavailable` run is an outage, not the expert's answer (§14 step 2).
Source: #446 · Date: 2026-12-05 · Applies to: Lane 1 T-302, Lane 2 T-302b

### FAQ-0029: What OCR confidence counts as low, and what does the low-confidence note do?
**Answer:** Below 0.6 on the 0..1 scale (`OCR_LOW_CONFIDENCE_THRESHOLD` in `localbox/box-extractor.ts`). The site's wrapper maps its own engine's score onto 0..1 so that 0.6 means "a reviewer should look". An artifact below it carries the `ocr_low_confidence` note. A version with any such artifact is shown with that flag in the review queue and **never auto-publishes**, whatever the collection policy (T-213). **Why:** plan §7.2 step 3 keeps OCR confidence as metadata, §16 asks for low OCR confidence to be surfaced, and §17 asks for low-confidence publication tests. The engine is the site's choice (`localbox/README.md`), so the scale is the wrapper's job.
Source: #445 · Date: 2026-12-05 · Applies to: Lane 2 T-211, T-213

### FAQ-0026: Who owns the TypeScript client for FAQ-0018's audience read and the typed `audience_refused` submit failure?
**Answer:** T-302. It extends FAQ-0024 from the SQL to the client wiring that calls it.
- **In `src/platform/knowledge/`, T-302 owns:**
  - in `submission-rpc.ts`, the `knowledge_submission_audiences_v1` client and the classifier that maps a 23514 DETAIL to `audience_refused`;
  - in `submission-handlers.ts`, the `audience_refused` status mapping;
  - `submission-audience.test.ts`;
  - the cases for these in `submission-handlers.test.ts` and `submission-rpc.loopback.test.ts`;
  - the later FAQ-0025 change in these same places, from a citation list to the run id.
- **T-302b keeps** the rest of those files, the submission payload contract in `src/contracts/`, and every route under `src/app/api/knowledge/`.
- **Still open:** who adds the route for the read (backlog D-53).
- **Labelling:** a PR under this carve-out carries the `cross-lane` label.

**Why:** the client only serves the audience picker and the containment rule that T-302 already owns, so one packet holds the rule, its read and their display. Shared files are split by named parts, recorded in both packets ([COORDINATION.md §3](COORDINATION.md)).
Source: [#340](https://github.com/TerraOI/TerraOI/pull/340) · Date: 2026-12-03 · Applies to: Lane 1, Lane 2, T-302, T-302b

### FAQ-0025: Should containment and the class rule trust the cited source versions the client sends with a saved answer?
**Answer:** No. The server works them out. In `submit_employee_knowledge_v1`, an `answer` or `correction` must name `p_agent_run_id`, and that run must exist in the caller's organization, have `requested_by` = the caller, and have status `answered` or `partial`. The cited set is then the distinct non-null `source_version_id` of that run's `agent_run_evidence`. A client-sent id outside that set is refused with `22023`. The derived set, not the client's, feeds the readability check, the class rule, FAQ-0018 containment and the stored `cited_source_version_ids`. `knowledge_submission_audiences_v1` takes the run id the same way, so the read and the submit still agree (`087` test 47). A `note` with no run keeps client-sent citations: it is the employee's own words, and no evidence exists to work from. **Why:** a client that drops or swaps a citation, or names someone else's run, could otherwise widen the audience or lower the class. The run's evidence is written by the server from the cited source rows (§6.2), so it is the record to trust.
Source: [#337](https://github.com/TerraOI/TerraOI/pull/337) (backlog D-49) · Date: 2026-12-03 · Applies to: Lane 1, Lane 2, T-302, T-302b

### FAQ-0024: Who owns the server half of FAQ-0018's audience containment: T-302 (the screens) or T-302b (the submission RPC)?
**Superseded in part by FAQ-0026** (T-302 also owns the TypeScript client for the read and the typed refusal).
**Answer:** T-302. Its Owns list adds one migration, which holds the containment re-check in `submit_employee_knowledge_v1` and the `knowledge_submission_audiences_v1` read, together with that migration's `001` rows and its `087` cases. `database.types.ts` is regenerated from CI. T-302b keeps the submission table, the rest of `087` and the routes. A PR that edits another packet's function body still carries the `cross-lane` label. **Why:** containment is the rule behind the audience picker T-302 builds, so one packet owns both the decision and its display. Each file still has one owner per part, recorded in both packets ([COORDINATION.md §3](COORDINATION.md)).
Source: [#337](https://github.com/TerraOI/TerraOI/pull/337) · Date: 2026-12-03 · Applies to: Lane 1, Lane 2, T-302, T-302b

### FAQ-0020: Another packet needs the production `GatewayDeps` builder, the CONFIG_DB configuration repository or the tenant-provider-policy read. Who builds them?
**Answer:** T-116, always. It owns the one production `GatewayDeps` builder, the configuration repository and the platform-configuration and tenant-policy reads in the non-exposed `gateway_config` schema ([T-116](tasks/T-116-provider-configuration.md); [#178 ruling](https://github.com/TerraOI/TerraOI/pull/178#issuecomment-6985784215)). A consumer such as T-117 never builds them, not even under FAQ-0007, which covers small edits to merged files and not moving a packet's unbuilt scope. The consumer writes `Consumes: T-116 PR-n (#…)` in the slice that uses the bundle, and `Does not consume:` until that slice merges (FAQ-0012). Until then it binds no stub bundle, default chain, no-op meter or in-memory audit store: no bundle means the turn answers `unavailable`. Expert definitions and prompt bodies are not provider configuration: their server-path loader belongs to the expert-registry owner, T-311 (FAQ-0021). If T-116's claimant is idle, the owner may hand the packet over, as in [#327](https://github.com/TerraOI/TerraOI/pull/327), but the scope does not move. **Why:** fail-closed holds only if one function assembles the bundle, and each file has one owner ([COORDINATION.md §3](COORDINATION.md)).
Source: [#297](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735) (T-117 D-1) · Date: 2026-12-03 · Applies to: Lane 2, `src/platform/gateway/`; any packet that consumes the gateway bundle

### FAQ-0016: A packet's route sits in a folder another packet owns (T-302's `POST /chat/feedback` under T-203's `src/app/(tenant)/chat/`). Which packet owns it?
**Answer:** The packet the route serves, by an explicit Owns amendment for that subfolder only: T-302 owns `src/app/(tenant)/chat/feedback/`, and T-203 keeps the rest of `src/app/(tenant)/chat/`. Record the carve-out in both packets' Owns lists. **Why:** the URL belongs next to the chat page it serves, and a subfolder carve-out keeps one owner per file (AGENTS.md §5.3, COORDINATION §1).
Source: #309 · Date: 2026-12-03 · Applies to: Lane 1, T-203, T-302

### FAQ-0012: Can I claim a slice of a packet when one of its dependencies is only partly merged?
**Answer:** Yes, if every part your slice consumes is merged and the slice writes nothing the unmerged part owns. Put a `Consumes:` line (the merged PRs you build on) and a `Does not consume:` line (the unmerged halves you avoid) in the draft PR body, and leave unticked any acceptance box that needs the unmerged half. No `provisional` label: that is for building on an assumption from an open question. If review finds the slice consumes an unmerged part, the PR waits. **Why:** COORDINATION §1.2 exists so nobody builds on work that is not on `main`. The precedent is T-111b ([#157](https://github.com/TerraOI/TerraOI/pull/157)), merged while T-104 and T-113 were only partly merged ([#196](https://github.com/TerraOI/TerraOI/issues/196)).
Source: #196 · Date: 2026-11-18 · Applies to: all claims

### FAQ-0008: How are brand assets (logos, symbols) served?
**Answer:** Platform assets from `brand/` are copied at build time into `public/brand/v<kit version>/` (generated, git-ignored, never committed). Customer assets are served by `GET /brand-assets/{configVersion}/{name}`, resolved from the request host and stored in `tenant_brand_assets`. Both send `Cache-Control: public, max-age=31536000, immutable`, because the version is in the path. **Why:** the kit stays the single source, and a host can never be asked for another tenant's asset ([#118](https://github.com/TerraOI/TerraOI/issues/118), T-103).
Source: #118 · Date: 2026-11-09 · Applies to: Lane 1

### FAQ-0007: I need a small change in another packet's merged files. What do I do?
**Answer:** Don't edit them. Ask on an issue; that packet's claimant (or the supervisor) can authorize a scoped edit that names the exact files and changes, and you make it in your own PR. **Why:** each file has one owner ([COORDINATION.md §3](COORDINATION.md)), and a named, scoped authorization keeps that true ([#44](https://github.com/TerraOI/TerraOI/issues/44)).
Source: #44 · Date: 2026-11-08 · Applies to: all

### FAQ-0006: Who may upload into a collection?
**Answer:** Anyone holding `knowledge.write` (the `contributor` role) or `knowledge.admin`, within the collection's project audience. Uploading is capture, not publication: content reaches employees only after review (T-213). **Why:** plan §6.2 and the publish predicate `user_may_publish_into` ([#39](https://github.com/TerraOI/TerraOI/issues/39)).
Source: #39 · Date: 2026-11-08 · Applies to: all

### FAQ-0005: Where do Lane 2 HTTP routes (job API, knowledge review API) live?
**Answer:** In `src/app/api/jobs/` and `src/app/api/knowledge/`, owned by Lane 2 and protected in CODEOWNERS; every other path under `src/app/` stays Lane 1. Implement the route in Lane 2 directly, with no thin re-export from Lane 1. **Why:** the route file is the auth boundary, so it belongs to the lane that owns the handler and its tests (plan §20.2). `scripts/lanes.mjs` picks the longest matching prefix, so the `lanes` CI check treats these folders as Lane 2.
Source: #11 · Date: 2026-11-05 · Applies to: Lane 2

### FAQ-0004: My feature needs to write a table the other lane owns. Who writes it?
**Answer:** The owning lane provides a scoped RPC (for example `create_collection_v1`) that enforces membership, role level and data-class rules; the other lane only calls it. Never write the other lane's table from your code or your own migration. **Why:** one place for the class and audience rules (plan §4.3, §6.2); knowledge tables grant members `select` only (#13).
Source: #10 · Date: 2026-11-05 · Applies to: all

### FAQ-0001: Can components import CSS, JS or values directly from `brand/`?
**Answer:** No. `src/platform/branding/` reads `tokens.json` and `brand-config.json`, validates them against the `TenantBrand` contract, and the app uses that. **Why:** one validated choke point for white-label modes (plan §5.1, [brand/README.md](../brand/README.md)).
Source: PR #1 · Date: 2026-11-05 · Applies to: Lane 1

## Tenancy and access

### FAQ-0031: How does a reader open a cited source? Can I sign a Storage URL for it?
**Answer:** Not with a signed URL. T-203's `GET /api/evidence/[id]` calls T-214's `cite_source_object_v1` on every click, then streams the object from Storage with the reader's own token. The response is `attachment` (or sandboxed for allow-listed PDF and image types), `nosniff` and `no-store`, and no URL or object key reaches the browser or an answer row. A citation whose version is no longer readable and published (including a superseded one) shows its quote and locators, not the file. Never add `createSignedUrl` under `src/`. **Why:** F24 asks to reauthorize and hold no durable signed URL (plan §11), and `workers/import-boundary.test.ts` allows exactly one signer, `workers/object-signing.ts` (ADR-0011). The design is recorded in ADR-0014, which lands with T-214's SQL PR.
Source: #296 · Date: 2026-12-05 · Applies to: Lane 1 T-203, Lane 2 T-214

### FAQ-0028: How do I hide one column of a table that members can read?
**Answer:** Revoke the table-level `select` from `authenticated`, grant the remaining columns back by name, and revoke the sensitive column explicitly. Before merging, list every `security invoker` function and every member-role `select *` on that table: each one starts failing with `42501` and must name its columns. Pin the result with `has_column_privilege` in pgTAP. **Why:** a column revoke does nothing while a table-level grant stands, and columns added later stay unreadable to members until granted by name. Precedent: `20261203190000_tenant_experts_bindings_revoke.sql`. Rulings: #298 (`embedding_indexes.provider_key`, `model`, with the `search_corpus_v1` rewrite) and #299 (`ingestion_jobs.lease_token`).
Source: #298, #299 · Date: 2026-12-05 · Applies to: all migrations

### FAQ-0027: Does a tenant RPC call send Supabase's `apikey` header as well as the user's token?
**Answer:** Yes. `withTenantRpc` sends the project's publishable (anon) key as `apikey`, beside the unchanged `authorization: Bearer <user access token>`. The key is a **required** field, `TenantRpcConfig.publishableKey`, and the same field is on every client deps type that builds one. Builders forward the `SUPABASE_ANON_KEY` binding without transforming it. `withTenantRpc` strips surrounding whitespace, then refuses, before any request leaves the process, an empty or non-printable key as `not_configured` (`publishable_key_unbound`) and a privileged key as `not_configured` (`publishable_key_forbidden`). A secret or service-role key is never allowed. Every reader of the binding (`withTenantRpc`, `identity/adapters.ts`, `identity/tenancy-data-api.ts` and `branding/brand-source.ts`) applies one shared check from `tenancy/publishable-key.ts` to the trimmed value ([#385 ruling](https://github.com/TerraOI/TerraOI/issues/385#issuecomment-7415578865)). It refuses a key that starts with `sb_secret_` (case-sensitive), and a key that contains a `.` but is not a legacy anon JWT: exactly three non-empty segments whose second segment base64url-decodes to a JSON object whose `role` is exactly `anon`. The other three readers treat a refused key as a missing binding. The key never appears in a log, error, run record or frame. RLS and `set_tenant_scope` still run as the user's token (FAQ-0011); the key only identifies the project to the gateway. **Why:** Supabase's docs say the Data API sits behind a gateway with key-auth enabled, and that keys go on the `apikey` header ([REST API](https://supabase.com/docs/guides/api), [API keys](https://supabase.com/docs/guides/api/api-keys)). So a hosted project is expected to reject a tenant RPC without one, and the staging check in #366 will confirm it. Neither CI nor a local `supabase start` gateway checks for the key, so only a hosted project would show the failure. The fix landed in #384, made by T-102 under FAQ-0007. A privileged key is refused at runtime because `identity/adapters.ts` (Auth REST), the sign-in host lookup in `identity/tenancy-data-api.ts` and `branding/brand-source.ts` send the same binding as the `Bearer` too. A secret key there would plausibly run as `service_role`, which bypasses RLS. Supabase's own refusal of secret keys keys off a browser `User-Agent`, so it would not catch a Worker's server-side fetch. The shared check is authorized to T-102 under FAQ-0007, in one Lane 1 PR limited to the files the #385 ruling names.
Source: [#366](https://github.com/TerraOI/TerraOI/issues/366#issuecomment-7402027354) (and [#167 N1](https://github.com/TerraOI/TerraOI/pull/167#pullrequestreview-5884300830)); amended by [#385](https://github.com/TerraOI/TerraOI/issues/385#issuecomment-7415578865) · Date: 2026-12-04 · Applies to: all lanes (every `withTenantRpc` caller, and every reader of `SUPABASE_ANON_KEY`)

### FAQ-0022: Where do `TenantContext.permittedServiceKeys` and `permittedProjectIds` come from in production? Can chat derive them from the experts list?
**Answer:** They come from one scoped SECURITY INVOKER RPC owned by T-102 (for example `current_access_v1(p_organisation_id)`, pgTAP slot `018`). It opens with `set_tenant_scope` (FAQ-0011) and returns three things from one transaction: the organisation's **enabled** `tenant_services` keys, the caller's memberships in **active** projects, and `organisations.policy_revision`. `resolveTenantContext` calls it only after `current_membership_v1` returns `active`, and stamps the revision it returns. A failed or malformed read is `backend_failure`, never `[]`. An empty list is refused `out_of_scope`. In M1, "permitted service" means tenant entitlement only; a later role narrowing goes inside this RPC, never in chat. "Permitted project" means active-project membership, in parity with T-214's `collection_is_readable`. Chat, the registry, condensation and the picker only read the context. Never derive the lists from `list_authorized_experts_v1`, and never trust its `service_key` in place of the context check. **Why:** the context is the only tenancy source (AGENTS.md §4.1; plan §4.1 step 4). Deriving the list from the grant rows makes the second check compare a row with itself, and that check stands in front of a privileged loader (FAQ-0021). Reading the revision in the same transaction lets the pre-delivery recheck catch a mid-run revocation.
Source: [#297](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735) (T-117 D-4) · Date: 2026-12-03 · Applies to: Lane 1 (`src/platform/identity/`, `src/platform/tenancy/`, `src/platform/chat/`), Lane 2 (`src/platform/agents/`, T-214)

### FAQ-0021: Where does chat's server path read an expert's definition, model chains and prompt body, when `expert_definitions` and `prompt_templates` are closed to every request role?
**Answer:** Through one SECURITY DEFINER function owned by T-311: `gateway_config.load_expert_release_v1(p_organisation_id, p_expert_key, p_expert_version)`, run as `toi_gateway_config` over CONFIG_DB. It has a pinned `search_path`, no table grants, revokes from `public, anon, authenticated, service_role` by full signature, and no `001` row. It returns at most one row, and only when all of these hold: the organisation is active; the service and the `tenant_experts` row pinned to exactly that version are enabled; the release and its prompt are both `published`; and no lifecycle switch has the expert `off`. The row carries the stored `organisation_id`, not the argument. In every other case it returns zero rows. The caller takes the organisation only from `TenantContext`, and the key and version only from the user-token `list_authorized_experts_v1` row. It calls the loader only after that read and the `permittedServiceKeys` check pass. A missing binding, an error or zero rows refuses the turn before the stream opens, never with an in-code fallback. `version_withdrawn` and `version_not_published` come from the grant row's status, and the row type stays in `src/platform/agents/` (not `src/contracts/`). Prompt bodies, model chains and `collection_bindings` never reach a frame, a log or an error message. **Why:** the path bypasses `auth.uid()` (FAQ-0011), so it must scope itself (plan §4.3). The role and pattern are already ruled ([#134](https://github.com/TerraOI/TerraOI/issues/134), [#199](https://github.com/TerraOI/TerraOI/issues/199)), so no new ADR is needed.
Source: [#297](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735) (T-117 D-3) · Date: 2026-12-03 · Applies to: Lane 2 (T-311, `supabase/migrations/`, `src/platform/agents/`), T-117

### FAQ-0018: How is "audience breadth" compared when an answer is saved as knowledge?
**Answer:** By containment, not a number. An audience is tenant-wide or one project. Tenant-wide is allowed only if every cited source is tenant-wide; project P only if every project-scoped cited source is P. Sources from two different projects allow no audience, and the save is refused with a reason. The server computes the allowed audiences for the form and re-checks the choice in `submit_employee_knowledge_v1`; the UI only renders the server's list. The class rule is unchanged: the stored class is the highest of the answer's dependencies. **Why:** two projects can't be ranked, so a numeric scale would let a Project A source be saved to Project B; a UI-only guard is not a guard (plan §6.2, FAQ-0014).
Source: #323 (backlog D-45) · Date: 2026-12-03 · Applies to: Lane 1, T-302

### FAQ-0017: A form template is re-versioned while a draft is open on the old version. Is the submit refused?
**Answer:** Only if the draft's version was retired. If it is still published, the submit is accepted and validated against the draft's own pinned version, never against the new one. A retired version is refused with an error naming that version. To force everyone onto the new version, retire the old one. **Why:** publishing v2 does not retire v1 (`form_templates_versioned_key`), and plan §16's invariant is "never a silent re-validation against the new version", which both cases keep.
Source: #320 · Date: 2026-12-03 · Applies to: Lane 1, T-301

### FAQ-0015: Who may approve, publish or revoke knowledge?
**Answer:** An active member holding `knowledge.review` at level `write` or above, or `knowledge.admin` at `admin`. Holding `knowledge.write` (the `contributor` role) is not enough: it lets you upload, not publish. This applies to `review_decision_v1`, `publish_knowledge_version_v1` and `revoke_source_v1`. Each of them also checks the collection's project audience, and independent review (#8) still refuses the uploader. **Why:** uploading is capture, not publication (FAQ-0006), so a contributor must not be able to approve their own upload ([#267](https://github.com/TerraOI/TerraOI/pull/267#issuecomment-7175242012)).
Source: #267 · Date: 2026-11-25 · Applies to: Lane 2, T-213

### FAQ-0014: Can a tenant remove its last admin?
**Answer:** No. Every RPC that can demote, revoke or deactivate a member refuses a change that would leave zero active holders of `members.admin` in the tenant, with `23514`. The guard lives in the database, not only in the page. **Why:** a UI-only guard is not a guard, and recovery would need a service-role action by the supervisor ([T-202](tasks/T-202-tenant-admin.md) rulings).
Source: #202 · Date: 2026-11-20 · Applies to: Lane 1, T-202

### FAQ-0013: A platform-scope form template needs a default collection, but collections belong to a tenant. Which row holds it?
**Answer:** A platform template is installed per tenant: one `form_templates` row per organisation, where `scope = 'platform'` means platform-authored and `organisation_id` means "installed in". `default_collection_id` is a collection of that same tenant, held by a composite foreign key to `knowledge_collections (id, organisation_id)`. The mapper drops `organisationId` for platform rows, so `src/contracts/form-template.ts` is unchanged. **Why:** plan §7.6 step 1 has a tenant admin (or the platform seed, in M1) publish the template, and RLS stays membership-based on every visible row (plan §4.3).
Source: #195 · Date: 2026-11-20 · Applies to: Lane 1, T-301
