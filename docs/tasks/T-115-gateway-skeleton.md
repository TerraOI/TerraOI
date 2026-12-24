# T-115 Gateway skeleton: route selection, clearance filter, compose, verifier pass 1

Lane: 2 · Week: 1 · Protected: yes (`src/platform/gateway/`) · Depends on: T-002, T-111 · Status: in progress (wyuinline) — **code complete; staging evidence owed** (COORDINATION §6a; [#92](https://github.com/TerraOI/TerraOI/issues/92) ruling, [#396](https://github.com/TerraOI/TerraOI/issues/396)). On `main`: **a** [#31](https://github.com/TerraOI/TerraOI/pull/31), **b** [#53](https://github.com/TerraOI/TerraOI/pull/53), the b/c fix [#76](https://github.com/TerraOI/TerraOI/pull/76), **c** [#56](https://github.com/TerraOI/TerraOI/pull/56) and **d** [#58](https://github.com/TerraOI/TerraOI/pull/58) (reached `main` through [#113](https://github.com/TerraOI/TerraOI/pull/113)), **T-115f** Claude adapter [#145](https://github.com/TerraOI/TerraOI/pull/145); the [#457](https://github.com/TerraOI/TerraOI/issues/457)/[#458](https://github.com/TerraOI/TerraOI/issues/458) pass-1 ruling [#506](https://github.com/TerraOI/TerraOI/pull/506) and [#87](https://github.com/TerraOI/TerraOI/issues/87) truncation handling [#509](https://github.com/TerraOI/TerraOI/pull/509), both merged 2026-12-16 ([#458](https://github.com/TerraOI/TerraOI/issues/458) is still open); pass 2 under the run's data class and tenant policy [#540](https://github.com/TerraOI/TerraOI/pull/540) (fixes [#532](https://github.com/TerraOI/TerraOI/issues/532), with T-215), merged 2026-12-17; conflicting authorities [#495](https://github.com/TerraOI/TerraOI/pull/495) ([#455](https://github.com/TerraOI/TerraOI/issues/455)), merged 2026-12-18; an absent or unrecognised finish reason is `"unknown"` in every adapter [#579](https://github.com/TerraOI/TerraOI/pull/579), merged 2026-12-20; Cloudflare Access header names, malformed usage counts [#620](https://github.com/TerraOI/TerraOI/pull/620), merged 2026-12-22. Open: the [#604](https://github.com/TerraOI/TerraOI/issues/604) binding slice (`record_fact` quote rule and chunk-sourced authority), which must merge before [T-117](./T-117-chat-composition.md) PR-6a. Owed: the staging Done evidence below (kill-the-box via T-314 and the external mock probe, per the [#92](https://github.com/TerraOI/TerraOI/issues/92) ruling).
Plan refs: §12.1 (pass 1), §12.3, §12.4 (chain walking), §10.1; F20 (=F31+F38), F31, F38, F19 (reserve only)

## Supervisor rulings to apply (2026-12-23)
- **A verifier outage is not a verdict** ([#549](https://github.com/TerraOI/TerraOI/issues/549), owner decision): without a verifier's reply, `compose.ts` shows only `source_fact` quotes and the answer is at best `partial`. The full rule is in [T-215](./T-215-verifier-pass2.md).

## Supervisor rulings to apply (2026-12-22)
[#605 ruling](https://github.com/TerraOI/TerraOI/issues/605#issuecomment-7964387238), part (b) 2. These supersede anything below that disagrees. Ready to build; merges before [T-117](./T-117-chat-composition.md) PR-6a.
- **`callModelGateway` does not throw for these faults** (`call.ts`):
  - `adapter.complete` throws: the attempt is recorded, reconciled as `ambiguous`, and the walk advances as for a provider failure.
  - `reconcile` fails: the walk stops with `budget_authority_unavailable` and nothing is delivered. [T-313](./T-313-budgets-run-audit.md)'s stale-row rule settles the row later.
- **Tests first:** a throwing adapter leaves an `ambiguous` row and the next provider is called; a failed reconcile delivers nothing.

## Supervisor rulings to apply (2026-12-06)
These supersede anything below that disagrees. From the T-402 findings [#457](https://github.com/TerraOI/TerraOI/issues/457) and [#458](https://github.com/TerraOI/TerraOI/issues/458) ([ruling](https://github.com/TerraOI/TerraOI/issues/457#issuecomment-7466186623)). Neither is live in production until T-117 wires chat (see T-117's 2026-12-06 sequencing ruling).
- **A `source_fact` is its quote** ([#457](https://github.com/TerraOI/TerraOI/issues/457)). In `verify-binding.ts`, a `source_fact` claim fails binding unless its `text` equals its cited `quotedText` after whitespace normalization; with several evidence refs, it must equal one of them. Anything else the composer says is an `inference`. Plan §12.1: "Keep quoted source text distinct from interpretation".
- **The delivered summary is checked** ([#457](https://github.com/TerraOI/TerraOI/issues/457)). In `compose.ts`, when pass 2 is `not_configured` or `no_eligible_verifier`, or the summary's verdict fails ([T-215](./T-215-verifier-pass2.md)), the delivered `summary` is platform-authored from the surviving claims, never the composer's prose (as on a refusal, ADR-0009).
- **An inference that cites no evidence is never delivered** ([#458](https://github.com/TerraOI/TerraOI/issues/458)). Compose drops it at pass 1, as pass 2 already does (`no_cited_span`). An answer with no grounded claim left refuses (`insufficient_support`). `src/contracts/answer.ts` does not change.
- **A candidate that breaks the contract is `invalid_output`, not an outage** ([#458](https://github.com/TerraOI/TerraOI/issues/458)). Compose checks the candidate against the contract's claim rules before `Answer.parse`, so `run-chat` no longer turns the throw into `unavailable`.
- **Proof:** each fix PR tightens the named tests in T-402's `document-bait.loopback.test.ts` under FAQ-0007 (see T-402's 2026-12-06 ruling and [FAQ-0032](../FAQ.md)), beside unit tests in `verify-binding.test.ts` and `compose.test.ts`.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Loopback harness** ([#92](https://github.com/TerraOI/TerraOI/issues/92), COORDINATION.md §6a): one listener per provider base URL; a `client_confidential` request leaves zero requests on the DeepSeek, OpenRouter and Workers AI listeners, the allowed listener receives the payload, and each adapter's built base URL is covered. The kill-the-box run is T-314's drill ([#74](https://github.com/TerraOI/TerraOI/issues/74)); the external-mock probe is re-run on staging in the same session.
- **Citation spans** ([#95](https://github.com/TerraOI/TerraOI/issues/95)): one Lane 2 PR — ADR-0008; the model cites `chunkId` + exact `quotedText` only; pass 1 derives the span (first exact occurrence in `body_text`, UTF-16 units); `ChunkEvidence.quotedText` required; tests for a non-BMP crossing quote and a quote from the second chunk of a rendered pack.
- **Refusal vocabulary** ([#97](https://github.com/TerraOI/TerraOI/issues/97)): one Lane 2 PR — ADR-0009; `refusalTemplates` gains required `insufficient_support`; compose selects `no_evidence` for an empty pack and `insufficient_support` when evidence existed but no claim survived. The same PR adds an optional `refusalKey` to `Answer` (`src/contracts/answer.ts`, the four keys), set exactly when `status` is `refused` or `unavailable`, with its contract test, recorded in ADR-0009 ([#137](https://github.com/TerraOI/TerraOI/issues/137)).
- **Truncation** ([#87](https://github.com/TerraOI/TerraOI/issues/87)): `finishReason` gains `"unknown"`; Workers AI returns it until a recorded staging response fixture proves its field; `unknown` at the output cap is handled as `length`, under the cap a parse failure is `possibly_truncated`; every attempt records `truncationReported`.

## Goal
The only place a provider SDK is called. Given a task class and a payload's data class, it picks
the eligible chain in cost order, calls the first provider that answers, and refuses rather than
relaxing clearance. Compose and the deterministic first-pass verifier run on top of it.

## Owns (may edit)
- `src/platform/gateway/` (route selection, adapters for `local_box` and `workers_ai`, circuit
  state, compose, pass-1 verifier), `src/platform/agents/compose.ts`
- `src/platform/gateway/*.test.ts`, `src/platform/agents/*.test.ts`

## Must not edit
`src/contracts/` (chain and clearance shapes are fixed by T-002), any provider SDK import outside
`src/platform/gateway/` (a blocking finding), `src/platform/retrieval/`

## Contract
[`PlatformProvider`, `TaskClass`, `CapabilityTier`, `ClearanceMatrix`,
`PLATFORM_DEFAULT_CLEARANCE`, `narrowClearance()`, `chainFollowsPlatformOrder()`,
`EmbeddingIndex`](../../src/contracts/provider-route.ts) and
[`ExpertDefinition.modelChains`, `minVerifierTier`](../../src/contracts/expert-definition.ts),
[`Answer`, `Claim`, `EvidenceRef`](../../src/contracts/answer.ts).
Behavior rules: [docs/contracts/model-chain.md](../../docs/contracts/model-chain.md).

**M1 verifier order (#9):** the `verify` chain starts at **Claude** — the expert *drops* `local_box`
from that chain (the box is not a verifier until an F35 evaluation proves a different, adequate model
on it) but never reorders what remains: each task class has its own order in
`DEFAULT_TASK_CHAIN_ORDER` (`src/contracts/provider-route.ts`). Configuration, not a code branch, and
clearance is never relaxed to find a verifier.

## Acceptance tests (write first)
Evidence added 2026-12-22: `file:line` of the test, under `src/platform/gateway/` unless a path is given; these run in
CI's `verify` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is still unproven.

- [x] positive: `public` compose walks local box → Workers AI and reports which tier answered
      — `call.test.ts:137`
- [x] negative: a `client_confidential` payload never reaches DeepSeek or OpenRouter, and never
      reaches Workers AI unless the tenant explicitly added it (which `narrowClearance` cannot do)
      — `call.test.ts:400` (zero calls to Workers AI, DeepSeek and OpenRouter, under a tenant policy that
      lists them); `route.test.ts:109`, `:122`
- [x] negative: a `restricted` payload with the local box offline returns `unavailable` — it does
      not fall through to any cloud provider
      — `call.test.ts:449`; `box-offline-drill.test.ts:132`
- [x] negative: for `verify` the first eligible provider is **Claude**, and no local-box verifier is
      selected before an F35-passing second model is configured on the box (#9)
      — `route.test.ts:329`, `:348`
- [x] negative: `verify` never selects the model that composed the answer
      ([#818](https://github.com/TerraOI/TerraOI/issues/818)), and never a tier
      below `minVerifierTier`; with no eligible verifier, `requirement` claims are withheld and the
      answer degrades to `partial`
      — the composer-model rule and the tier floor `route.test.ts:377`, `:394`; withheld and `partial`
      `src/platform/agents/compose.test.ts:777`, `:932`
- [x] advance on connection failure, timeout, 429, 5xx, context overflow and invalid structured
      output; a circuit opens after repeated failures and closes after a successful health check
      — `call.test.ts:174` (one case per kind); `circuit.test.ts:14`, `:43`; `route.test.ts:443`
- [x] every attempt is metered in units even on free tiers, and each attempt has a reservation
      before the call and a reconciliation after (ambiguous timeout counts as potentially billed)
      — `call.test.ts:504` (the free local box included), `:533`; the reservation comes first: `:722`
      (when it throws, no provider is called)
- [x] failure: no secrets in logs; provider names are absent from employee-visible output
      — `failure-secrets.test.ts:279` (every adapter), `:301`-`:401` (the gateway call and each of its ports;
      #801, green on main `9ca4bfad` ([run 51394894517](https://github.com/TerraOI/TerraOI/actions/runs/51394894517)));
      provider names `call.test.ts:1136`, `:1226`
- [x] pass 1: a claim citing a chunk id that was not retrieved in this run, a span that does not
      exist in that chunk version, or a quoted text that is not verbatim → rejected
      — `verify-binding.test.ts:156`, `:166`, `:174`, `:182`. Since ADR-0008 the span is derived from the
      quote and a model cannot send one (`:78`, `:93`), so a span that does not exist is a quote that is
      not found

## Done evidence
`pnpm verify`; staging: kill the local box (or point the tunnel at nothing) and show the chain
advancing with the fallback recorded; `client_confidential` probe with a mock that records which
provider received the payload — DeepSeek/OpenRouter must show zero calls.

## T-115f Claude adapter (added 2026-11-08 by the #46 ruling)
Without it the week-1 demo ("a cited, verified answer") cannot run: `verify` starts at Claude (#9), so
every answer would degrade to `partial`. Small slice, same Owns as above.
- The adapter goes in `src/platform/gateway/adapters`, behind the existing import-boundary guard. No
  Anthropic SDK or HTTP call outside `src/platform/gateway/`.
- **The clearance filter decides** what reaches Claude. This slice does not relax clearance: a data
  class not cleared for `claude` still never leaves.
- The credential is read per call from a Worker secret, like the Workers AI token (`4dd0501`). Tests
  use an injected fake and never a real key.
- Acceptance: a `verify` call for a cleared class reaches the fake Claude adapter and is metered; an
  uncleared class never reaches it; a missing secret is `unavailable`, never a crash or a logged key.
- **Human step (§20.8, owner):** Anthropic account, spend limit, and the API key as a `wrangler secret`
  on staging ([T-004](./T-004-infrastructure.md)). Agents never handle the key.

## Out of scope
DeepSeek/OpenRouter adapters and passive health checks (T-314), budgets and rate limits as a
feature (T-313), verifier pass 2 and compose retry on the next tier (T-215), reranking.
