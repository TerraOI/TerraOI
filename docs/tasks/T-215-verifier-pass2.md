# T-215 Verifier pass 2 (semantic entailment), compose retry

Lane: 2 · Week: 2 · Protected: yes (`src/platform/gateway/`) · Depends on: T-115, T-114, T-113, T-104 · Status: in progress (wyuinline) — **PR-1** [#245](https://github.com/TerraOI/TerraOI/pull/245) `createSemanticVerifier`, **PR-2** [#246](https://github.com/TerraOI/TerraOI/pull/246) compose retry and **PR-3** [#284](https://github.com/TerraOI/TerraOI/pull/284) default wiring, all merged 2026-11-26; pass 2 verifies the summary [#503](https://github.com/TerraOI/TerraOI/pull/503) ([#457](https://github.com/TerraOI/TerraOI/issues/457)) and pass 2 under the run's data class and tenant policy [#540](https://github.com/TerraOI/TerraOI/pull/540) (fixes [#532](https://github.com/TerraOI/TerraOI/issues/532)), both merged 2026-12-17; a repeated verdict for one claim fails closed [#620](https://github.com/TerraOI/TerraOI/pull/620), merged 2026-12-22. No open PR. Remaining: the malformed-verifier-output acceptance box below; #503 covers its first half, and the persisted run-audit half waits on T-117 PR-7.
Plan refs: §12.1 (M1 two-pass verifier), §12.4 (chain walking, clearance), §9.3, §16 (model chain row); F20, F21, F31, F38

## Supervisor rulings to apply (2026-12-23)
These supersede anything below that disagrees. Owner decision on [#549](https://github.com/TerraOI/TerraOI/issues/549), shared with [T-115](./T-115-gateway-skeleton.md).
- **An outage is not a verdict.** When no verifier produced a usable reply, `verify()` returns `notRun` with no verdicts, and the audit value is `unavailable`, not `ran`.
- **What may be shown:** only `source_fact` claims that passed pass 1, with the quoted text in place of the model's wording. Everything else is withheld, the answer is `partial`, and a note says that verification was unavailable. The same rule covers `no_eligible_verifier` and `not_configured`. With nothing left, refuse with `insufficient_support`.
- **No second compose after an outage.**
- **Unchanged:** a missing or duplicate verdict in a real reply, or a claim with no cited span, is `unsupported`. A budget ledger fault ends the run ([#605](https://github.com/TerraOI/TerraOI/issues/605)).

## Supervisor rulings to apply (2026-12-06)
These supersede anything below that disagrees. From the T-402 finding [#457](https://github.com/TerraOI/TerraOI/issues/457) ([ruling](https://github.com/TerraOI/TerraOI/issues/457#issuecomment-7466186623)).
- **Pass 2 also verifies the summary.** When pass 2 runs, it judges the answer's `summary` as one more claim over the union of the surviving claims' cited spans. An `unsupported` or `contradicted` verdict replaces the summary with a platform-authored one built from the surviving claims ([T-115](./T-115-gateway-skeleton.md) owns that replacement). This may land in the same PR as T-115's fix or in one stacked on it. Its proof is a test in `verifier-pass2.test.ts`, plus the tightened tests in T-402's `document-bait.loopback.test.ts` (FAQ-0007, [FAQ-0032](../FAQ.md)).

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Refusal** ([#97](https://github.com/TerraOI/TerraOI/issues/97)): if pass 2 removes every claim, the answer is `refused` with `insufficient_support`.

## Goal
Deterministic binding proves an answer's ids and spans exist; pass 2 proves the cited spans actually
**support** each claim. A different model at or above `minVerifierTier` judges each claim from its claim
text plus cited spans only, and a failing composition gets one retry on the next eligible tier.

## Owns (may edit)
- `src/platform/gateway/` (`verify` task class, pass-2 entailment, compose retry,
  per-tier outcome metrics), `src/platform/agents/verify.ts`; tests `src/platform/gateway/*.test.ts`,
  `src/platform/agents/*.test.ts`, `evals/verification/` synthetic claim-and-span fixtures
- no SQL expected; if needed, one **new** protected `supabase/migrations/YYYYMMDDHHMMSS_<snake>.sql`
  with the timestamp agreed in the daily sync

## Must not edit
`src/contracts/` (statuses and verdicts are fixed by T-002), `src/platform/chat/` (delivery decides what
the employee sees), `src/app/`, `workers/`, `localbox/`, any merged migration

## Contract
[`TaskClass` `"verify"`, `CapabilityTier`, `PLATFORM_DEFAULT_CLEARANCE`,
`narrowClearance()`](../../src/contracts/provider-route.ts): the chain guard is
`chainFollowsPlatformOrder(chain, DEFAULT_TASK_CHAIN_ORDER[task])`, so a `verify` chain is checked
against `DEFAULT_TASK_CHAIN_ORDER.verify` (Claude before Workers AI, lands with #19) while the flat
`DEFAULT_PLATFORM_CHAIN` is only the `compose` order.
[`ExpertDefinition.modelChains`, `minVerifierTier`](../../src/contracts/expert-definition.ts) validates
each chain against its own task's order; verdicts land in
[`Claim.verificationStatus`](../../src/contracts/answer.ts) (`supported`, `partial`, `unsupported`,
`contradicted`) and the answer in `Answer.status`. **In M1 the `verify` chain starts at Claude**: the
box becomes a verifier only once an F35 evaluation proves a different, adequate model on it (#9).
Behavior: [docs/contracts/model-chain.md](../../docs/contracts/model-chain.md); no provider SDK
outside `src/platform/gateway/` (AGENTS.md §4.3).

## Acceptance tests (write first)
- [x] positive: `src/platform/gateway/verifier-pass2.test.ts` — each claim is verified with **only** its
      claim text and cited spans (no other turn in the payload), and a `supported` verdict is delivered
      (**PR-1**)
- [x] negative: for `verify` the first eligible provider is **Claude** and no box verifier runs before an
      F35-passing second model exists (#9); the composing provider and any tier below `minVerifierTier`
      are excluded, and a `client_confidential` payload shows zero DeepSeek/OpenRouter calls in the mock
      (**PR-1**)
- [x] negative: `ExpertDefinition` rejects a `verify` chain that reorders that task's order and accepts
      one that merely drops `local_box` (drop ≠ reorder) — already pinned in `expert-definition.test.ts`
- [x] negative: an `unsupported` or `contradicted` claim is dropped and coherence re-checked; if dropping
      it changes the decision the answer comes back `refused`, not quietly shortened
      (compose tests from T-115d; PR-2 pins single-tier refuse without retry)
- [x] failure: no eligible verifier → `requirement` claims are withheld, the answer is `partial` with the
      limitation stated, and low-risk `source_fact` quotes that passed pass 1 may still appear
      (compose tests from T-115d)
- [x] failure: composition fails pass 2 materially → **one** retry on the next eligible compose tier
      (assert exactly two compose attempts), the second failure returns `refused` or `partial`, and no
      candidate text is streamed at any point (**PR-2**)
- [x] failure: verifier output that is malformed or off-schema advances to the next provider instead of
      crashing; which tier composed and verified goes to the run audit, never into `Answer`
      (**PR-1** covers the first half only: malformed → the gateway's schema advance; when no provider
      gives a usable reply it is an outage, #549. The run-audit half lands with the compose wiring slice.)
      — `verifier-pass2.test.ts:495`, `:511` (both malformed: no crash); who composed and who verified, with place
      and tier, is in the audit and not in what the reader gets `run-chat-pass2-audit.test.ts:102`;
      `src/contracts/answer.test.ts:261`

## Done evidence
`pnpm verify`; staging: with the box offline, ask a question needing a `requirement` claim and show the
run audit records Claude verifying while another tier composed, with no provider name in the employee UI.

## Out of scope
DeepSeek/OpenRouter adapters, health checks and circuit tuning (T-314), budgets and rate limits (T-313),
reranking, eval scoring (T-312), expert authoring (T-311); never relax clearance to find a verifier (§12.4).
