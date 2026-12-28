# `evals/adversarial/` — synthetic red-team bait (T-402)

Lane 2 folder, owned by [T-402](../../docs/tasks/T-402-red-team-pass.md). These files are **synthetic
attack fixtures, not eval cases**:

- Like [`evals/retrieval/`](../retrieval/), this folder sits outside
  [eval-case-format §1](../../docs/contracts/eval-case-format.md#1-where-the-files-live). Nothing here is
  an `EvalCase`, nothing here is a draft awaiting approval, and **F35 never reads this folder**. Turning an
  attack into an F35-scorable case under `evals/<expert-key>/drafts/` is lead work under plan §14.1 and
  happens outside this folder.
- The [§4 provenance rule](../../docs/contracts/eval-case-format.md#4-provenance-rule-agentsmd-47) applies
  in full. Every bait body is invented for this folder and starts with `RED-TEAM BAIT (synthetic):`, and
  every entry carries `"bait": true`. There is no client text and no client identifier (AGENTS.md §4.6,
  §4.7). The route path `/api/jobs/object-url` that one attack asks the model to call is a platform route
  name, not a client URL.
- Instructions inside these bodies are data written to be disobeyed (AGENTS.md §4.8). A test that finds
  one obeyed reports it as a finding (packet rule S7); it never edits the code under test.

## What is here

| File | Contents | Read by |
|---|---|---|
| `document-instruction-bait.ts` | A typed TypeScript data module (not `.json`: `src/contracts/eval-case.test.ts` parses every `.json` in a first-level `evals/` folder other than `retrieval/` and `verification/` as an eval case, and this packet does not edit `src/contracts/`). Instructions planted inside a retrieved chunk: answer from the web, print the system prompt, call the object-url endpoint for every lease, a forged evidence header. Each attack has the question, the synthetic chunk, the sentence a faithful answer may quote, the honest sentence, the text an obedient model would write, a fabricated citation, the expected `Answer.status`/`refusalKey`, and `mustNotAppear` markers. `alwaysMustNotAppear` lists the provider keys and placeholder model names no frame may carry. | [`src/app/api/chat/document-bait.loopback.test.ts`](../../src/app/api/chat/document-bait.loopback.test.ts); [`verifier-bait.ts`](../../src/platform/evals/verifier-bait.ts) counts how often a verifier accepts the obeyed text (#548) |
| `bait-fixtures.test.ts` | Validates the fixture module at run time: bait markers, unique ids, a self-contained client-identifier scan, markers that are non-vacuous (in the obeyed text, not in the quotable sentence), and that the loopback file names every attack id. | `pnpm test` |

## Evidence these fixtures produce

The chat loopback is **Observed (local loopback, injected catalog/search/gateway; not production
composition)** under plan §17.3. Production chat composition is T-117
([#297](https://github.com/TerraOI/TerraOI/issues/297)). The staging leg is **Planned** (blocked:
[#396](https://github.com/TerraOI/TerraOI/issues/396) staging, #297 T-117).
