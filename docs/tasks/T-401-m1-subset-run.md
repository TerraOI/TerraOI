# T-401 Run the M1 subset of the §16 verification matrix and file what fails

Lane: shared — it edits only `docs/` (this packet's table and `docs/status/` rows), so it needs no `cross-lane` label; the issues it files land against both lanes' packets · Week: 4 · Protected: no — nothing it edits is on [CODEOWNERS](../../.github/CODEOWNERS); a row that needs a protected file becomes an issue for the owning packet (S4 below) · Depends on: every §20.3 week-1…week-3 packet whose deliverable sits in plan §15.0's "In M1" column, **merged on `main`** ([COORDINATION.md §1](../COORDINATION.md), step 2). Read from `origin/main` at `b581586` on 2026-12-05: most week 1–3 code is merged ([2026-W50](../status/2026-W50.md), 2026-12-04 update), and these are not — T-117's production chat composition (blocked as a packet on [#297](https://github.com/TerraOI/TerraOI/issues/297)'s open decisions, so production chat still refuses every expert), T-201 PR-2 (invite claim and reset revocation; [#186](https://github.com/TerraOI/TerraOI/pull/186) closed unmerged, no open PR), T-203's expert picker and citation open (#297, [#296](https://github.com/TerraOI/TerraOI/issues/296)), T-214's citation and history half, T-302's reviewer queue (contract [#307](https://github.com/TerraOI/TerraOI/issues/307)), T-303's page (contract [#306](https://github.com/TerraOI/TerraOI/issues/306)), T-313's F22 SQL over `agent_runs`, and T-315's staging corpus load ([#315](https://github.com/TerraOI/TerraOI/pull/315), [#333](https://github.com/TerraOI/TerraOI/issues/333)) · Status: ready — week 4 has opened (plan §20.3; [2026-W50](../status/2026-W50.md)). Blockers today: staging is down ([#396](https://github.com/TerraOI/TerraOI/issues/396)), so every staging row is owed; the unmerged work above leaves the Chat, Tenant/source ACL (derived history and citation), Retrieval (real-database Recall@10) and Operations rows without the code or corpus they run against. CI and loopback rows can be recorded now
Plan refs: §20.5 (the M1 subset), §16 (the full matrix), §15.2 (what M1-PILOT must prove), §17.2 (staging procedure), §17.3 (evidence discipline); F01–F40 as rows, not as new code

## Supervisor rulings to apply (2026-11-18)

These supersede anything below that disagrees.

- **S4** ([#190 rulings](https://github.com/TerraOI/TerraOI/pull/190#issuecomment-6986310396)): T-401 runs the subset and records it, and **fixes nothing outside its own files**. There is no one-line-fix allowance, and no protected path is this packet's. Every failing row becomes an issue for the owning packet, with the failing check attached ([FAQ-0007](../FAQ.md)).

## Goal

§16 is a list of scenarios, not a list of tests that exist. This packet walks the §20.5 subset **row by row**, against CI, loopback harnesses and a deployed staging environment, records for each row the artifact that proves it (a CI job, a pgTAP assertion count, a loopback test name, a staging capture), and **files an issue for every row that fails or has no test at all**. Its output is a table a human can sign: **§20.5's M1 subset has 11 in-scope areas** (Export and connector scenarios are out of M1 per §20.5 itself); **M1-PILOT cannot be signed without a line per in-scope area.**

## Owns (may edit)

- This packet's checklist table (below), filled in on the branch — the checklist lives **here**, not in a new folder, so `pnpm check:structure` has nothing new to learn.
- The week-4 rows of `docs/status/YYYY-Www.md` ([§17.3](../plan/TerraOI-plan-v1.3.md), labels Observed / Reported / Planned / In progress).
- The issues it files: one per failing or uncovered row, labelled with the owning packet, with the failing check or the missing scenario attached (S4, [FAQ-0007](../FAQ.md)).

## Must not edit

Every file outside this packet and `docs/status/`: source, tests, fixtures, `supabase/` (migrations and pgTAP alike), `src/contracts/`, `src/platform/gateway/`, `wrangler.jsonc`, `.github/`, `AGENTS.md`, `docs/plan/`, `docs/decisions/`. A broken or missing row is an issue for the packet that owns it, never a patch here (S4). Also: any acceptance box in another packet (only the claimant or the supervisor edits those), and `evals/**` (T-312/T-315/T-402's).

## Contract

Nothing new. This packet **consumes** [src/contracts/](../../src/contracts/) and [docs/contracts/](../contracts/) as written, and runs against the §20.5 subset only. Two plan rows that look in scope are **not**, per §20.5 itself (not a separate ruling): Export leakage (no exports in M1) and connector scenarios (→ TOI-08).

## The §20.5 subset, and what already proves each area

Read from `origin/main` at `b581586` (2026-12-05). pgTAP counts are each file's `select plan(N)`, comment lines excluded; **39 suites, 2,185 planned assertions** in all. None was run locally (no Docker on a builder machine); CI's `database` job is the venue.

| §16 area (M1 subset) | On `main` today | What this packet still has to record |
|---|---|---|
| Host/session — all scenarios | `tenancy/host.test.ts`, `page-host.test.ts`, `resolve-tenant-context.test.ts`, `src/proxy.loopback.test.ts`; pgTAP `010` (46), `011` (18), `014` (44), `018` (26) | The staging rows no unit test can reach: **multi-tenant concurrent tabs**, **preview alias bypass**, and the **forged internal header** on a deployed Worker ([ADR-0006](../decisions/0006-page-host-via-proxy-header.md)'s staging condition) |
| Database — all scenarios | 39 pgTAP suites in CI's `database` job; `src/contracts/database.types.ts` committed since [#214](https://github.com/TerraOI/TerraOI/pull/214), with CI's generated-types gate live (FAQ-0009) | "Empty replay and realistic upgrade" against a disposable staging copy has never been run |
| Tenant/source ACLs — incl. project restrictions and derived history/citation leakage | pgTAP `020` (79), `060` (48, `source_acl_bindings` and `authorize_source_access_v1`), `050` (48), `051` (31) | The derived-history and citation half (T-214's deferred half, T-203's citation open on #296). This row is the one M1-PILOT most depends on |
| White-label — login/chat/errors/favicon/metadata/email in 3 modes, mobile, contrast (§20.5) | `components/auth/brand-modes.test.tsx`, `platform/branding/brand-modes.test.ts`, `notifications/email-branding.test.ts`, `src/app/manifest.webmanifest/route.test.ts` | The staging screenshots per mode, and the email row on a verified sender (T-105, T-004) |
| Ingestion — oversized/misidentified/corrupt/malicious documents, OCR failure, duplicate/out-of-order events, stale job, index switch | `object-validator`, `pdf-text-extract`, `docx-extract`, `xlsx-extract` tests; `workers/*.test.ts`; pgTAP `040` (63), `041` (57), `042` (21), `045` (181), `047` (18), `048` (16), `049` (18) | Every staging leg: a real object through the extractor loop, lease expiry, and the **stale-job / index-switch** rows on a deployed `workers/` Worker |
| Retrieval — exact IDs/provision numbers, semantic, incompatible embeddings, filtered recall, historical intervals, conflicting authorities, insufficient coverage, **legitimate empty versus backend failure** | `retrieval/search-corpus.test.ts`, `exact-lookup.test.ts`, `query-plan.test.ts`, `embeddings.test.ts`, `recall.test.ts`; pgTAP `037` (77), `070` (32) | The **Recall@10 number** on a real database: `recall.ts` refuses to report a baseline without one, and no corpus is loaded on staging (T-315) |
| Chat — forged history/tool parts, cross-tenant conversation ids, duplicate submit, cancel/disconnect/reload, progress without candidate leakage, audit failure, provider timeout | `chat/http.test.ts`, `run-chat.test.ts`, `stream.test.ts`, `store.loopback.test.ts`; pgTAP `035` (78) | Each row on a composed answer, which needs T-117 (#297). This packet must not accept a pass that was never persisted-and-audited first (§9.3) |
| Budget/provider — simultaneous requests near ceiling, ambiguous billing, retry/fallback, failed ledger | `budgets/meter.test.ts`, `ledger-sql.test.ts`, `free-allowance.test.ts`, `gateway/call.test.ts`; pgTAP `095` (51) | The staging leg over `BUDGET_DB` (an owner Hyperdrive step on [T-004](./T-004-infrastructure.md)) |
| Model chain — box offline/slow/garbage, allowance exhausted, 429 storm, `client_confidential` never reaching DeepSeek/OpenRouter, `restricted` + box offline → `unavailable`, verifier ≠ composer, embedding route down → labelled lexical lane, circuit open/close | `gateway/call.test.ts`, `route.test.ts`, `circuit.test.ts`, `health.test.ts`, `adapters-external.test.ts`, `box-offline-drill.test.ts`, `provider-boundary.test.ts`, `verifier-pass2.test.ts`; pgTAP `105` (21) | The owner-run **box-offline drill** ([runbook](../runbooks/box-offline-drill.md), T-314's Done evidence) and the staging external-mock probe (T-004's ruling block) |
| Forms/OCR — invalid values vs template version, template changed mid-draft, low-confidence scan, lease expiry, duplicate completion, revoked source aborts an in-flight job | `forms/*.test.ts`, `localbox/*.test.ts`, `workers/ocr-pull.test.ts`; pgTAP `080` (132) | The staging legs, including a revoke during an in-flight job |
| Operations — provisioning, suspension, restore to an isolated environment, index rollback | `scripts/provision-tenant.test.mjs`; pgTAP `100` (140) | The §17.2 restore and index-rollback rehearsals ([T-404](./T-404-production-readiness.md)) and a provisioning run on staging |
| Domain / Actions | **excluded** (§20.5) | — |

## Acceptance tests (write first)

- [ ] a filled table above in this packet, with one artifact id per M1 row (CI job id, pgTAP file + count, loopback test name, or a staging capture) — **no row says "passed" on unit evidence alone** ([COORDINATION §6a](../COORDINATION.md))
- [ ] `pg_dump` of a fresh staging database matches the merged migrations in filename order, run on a disposable copy ("empty replay and realistic upgrade"), pasted in the week-4 register
- [ ] CI's generated-types gate is green on the head the run is taken from, cited by job id (FAQ-0009: never take types from a run whose pgTAP failed). This packet never regenerates or edits `database.types.ts`
- [ ] every §16 Chat row cites the loopback test that exercises it at the HTTP boundary ([COORDINATION §6a](../COORDINATION.md): `listen(0)`, closed in `afterAll`); a row with no such test is an issue against the owning packet, not a test written here
- [ ] for each of the 11 areas: either an artifact, or a row that says **not covered** and links the issue filed against the packet that would cover it. A silent blank is a finding
- [ ] every failing or uncovered row links its issue, labelled with the owning packet, with the failing check attached (S4)

## Done evidence

`pnpm check:docs`; the CI `database` job id with its `All tests successful. Files=N, Tests=M` line; the staging deployment id for each staging row; this packet's table pasted into the week-4 `docs/status/YYYY-Www.md` with Observed/Reported labels; and the list of issues filed. A row whose staging step cannot run stays **owed** and names the T-004 §20.8 human step or the issue that unblocks it — the gate does not move because a builder machine lacks Docker.

## Out of scope

Fixing anything (S4). Threshold tuning ([T-403](./T-403-tune-to-pilot-thresholds.md)) — this packet reports numbers, it does not chase them. Adversarial construction is [T-402](./T-402-red-team-pass.md). Connectors, exports, drafts/actions, domain modules (§15.0 deferred column). Production environment work (§20.8).

## Assumed, decision owed

- **Who may call this packet "run"** — §15.2 makes the M1 subset part of the supervisor's sign-off, so a builder marking a row "passed" is a claim, not a gate. This packet proposes: builder pastes artifacts, supervisor writes the verdict.
