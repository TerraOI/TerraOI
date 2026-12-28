# Chat protocol

Schemas: [`chat.ts`](../../src/contracts/chat.ts), [`answer.ts`](../../src/contracts/answer.ts) ·
Plan §9.2–§9.4, §10.1, §12.1 · Functions F17, F21–F24, F29

## Request

`ChatRequest` is TerraOI's **logical** contract. The route normalizes the pinned AI SDK envelope
into it, then validates. It has no organization, user, role, host or data-class field: those come
from the verified session and host only. Attachments are not read yet, so a request with a non-empty
`attachmentIds` is refused (400 `invalid_question`) before any run; absent or `[]` is accepted. `idempotencyKey` identifies the logical run, so a retry
or a reconnect reuses it and a deliberate new question gets a fresh one (plan §9.2).

**A question longer than search accepts is refused before anything is stored or run**
([#681](https://github.com/TerraOI/TerraOI/issues/681#issuecomment-8039000759), owner decision 2026-12-24).
Search takes at most 2,000 characters (`MAX_QUERY_CHARS` in
[`search-corpus.ts`](../../src/platform/retrieval/search-corpus.ts)), so `POST /api/chat` answers a longer
question with 400 `question_too_long` and "Your question is too long. Shorten it to 2,000 characters or
fewer." The length is counted as search counts it: UTF-16 units, after the space around the text is
trimmed. `ChatRequest` keeps its 32,000 limit, and the body limit still follows that one
([#581](https://github.com/TerraOI/TerraOI/issues/581)). The chat screen counts the same way: past the
limit it shows the count and turns off Ask, and it never cuts pasted text.

`projectId` is a **filter, not a grant** (issue #16 N5). The route must reject a value that is not
in `TenantContext.permittedProjectIds` before any retrieval runs — as `out_of_scope` or the
generic no-access response, never by disclosing that the project exists (§8.2). A missing
`projectId` means "the projects this employee may see in this service", which the server computes
from the same context; the client never sends a list. Checking it is not optional: the retrieval
lane trusts the context, not the request.

**A conversation keeps the project it started with, or none** ([#680](https://github.com/TerraOI/TerraOI/issues/680),
owner decision 2026-12-23). The first question fixes it, and the server reads it back from the database on
every question:

- a follow-up that sends no `projectId` searches only the stored project;
- a follow-up that names a different project is refused. That includes any project named in a conversation
  that has none: start a new conversation instead;
- on every question the person must still be able to see the stored project, and the chosen expert must be
  allowed for it. The search never becomes wider;
- a conversation without a project searches every project the employee may see, as a missing `projectId`
  does above.

Each refusal is 403 `out_of_scope` with the same sentence, before the question is stored, so it does not
say whether a project exists. The expert belongs to the question, not to the conversation: it may change
between questions, and each run records its own.

Client-forged assistant/system/tool turns are rejected because `message` is a strict single-user
object; history is reloaded from authorized server state (F17), never from the transcript.

## Progress, then a verified answer

`ProgressEvent` is a discriminated union over `routing | searching | reading_records | verifying
| tier_changed`. Nothing in it can carry factual text, SQL, record ids or provider names:

| Event | What an employee may learn | Guard |
|---|---|---|
| `routing` | which expert is suggested and how confident the suggestion is (F29) | below threshold → the UI asks the employee to choose; an explicit pick always wins |
| `searching` | search started, and `retrieval_mode: lexical_only` when the pinned embedding route is down (§8.1) | degraded quality is stated, not hidden |
| `reading_records` | which tool keys ran | keys only, so hidden records are not disclosed (§8.2) |
| `verifying` | the answer is being checked (§12.1 pass 1 and 2) | — |
| `tier_changed` | "using a backup model; this may take longer", with chain positions | provider names are tenant-admin detail (§9.3); `reason` is the closed `TierChangeReason` enum (`provider_unavailable`, `quota_exhausted`, `clearance`, `capability_tier`, `composing_model`, `output_rejected`, `deadline`), so no free text can leak a provider, model or internal error (issue #16 N5) |

Unverified candidate text never reaches the browser (AGENTS.md §4.5, TOI-ADR-07). The final
`Answer` is persisted with audit and usage **before** delivery (F22); a client disconnect does not
prove a provider call was cancelled or unbilled.

**The final frame's event name says whether it was saved** ([#682](https://github.com/TerraOI/TerraOI/issues/682), owner ruling
2026-12-22). A saved answer goes out as `answer`. One that was not saved goes out as `withheld`, with
the same `Answer` shape. The only answer the server may send unsaved is a claim-free `refused` or
`unavailable` template ([`stream.ts`](../../src/platform/chat/stream.ts)). It is sent when:

- access changes mid-run, or the completion write is refused, and the run stays `running`;
- the expert, or a provider that answered a compose or verify call of the run, is switched off before
  delivery, or that cannot be read within 5 seconds ([#811](https://github.com/TerraOI/TerraOI/issues/811));
- a request replays a run that has not finished ([#605](https://github.com/TerraOI/TerraOI/issues/605));
- a finished run's stored answer cites sources this employee can no longer read.

The browser shows a `withheld` answer but offers no rating: `rate_answer_v1` rates only a finished
run, and in the last case the employee has not been shown the stored answer. A `withheld` frame that is
not such a template stops the read.

## Answer and evidence

`Answer` requires `unknowns` and a `dataClass` (the highest class among the answer's
dependencies, §6.2). Rules the schema enforces:

- a `source_fact`, `requirement` or `record_fact` claim needs at least one `EvidenceRef`;
- an `inference` with no evidence must state a `limitations` entry, and is labeled;
- `status: answered` needs at least one **non-inference claim that carries evidence**; an answer made
  only of inferences, however many, is `partial` at best (issue #16 N2). `refused`, `partial` and
  `unavailable` may have none;
- `refusalKey` is required exactly when `status` is `refused` or `unavailable`, and absent otherwise;
  `no_evidence` / `insufficient_support` / `out_of_scope` ⇒ `refused`, and `unavailable` ⇔
  `unavailable` ([ADR-0009](../decisions/0009-refusal-vocabulary.md), #97 / #151);
- evidence rows are typed (`chunk` with source version + chunk + span, `record` with tool call +
  record version + observed-at, `form_field` with submission + field path + template version);
  spans are ordered, and a URL or signed object reference cannot be represented.

A `chunk` citation of a saved answer or correction carries `savedAnswer: true`, and the page shows "Saved answer, reviewed
by a colleague" beside it. The platform sets it, never a model ([ADR-0030](../decisions/0030-saved-answer-label.md)).

Citation access is a separate call (F24): `GET /api/evidence/:id`, where `:id` is the citation's `chunkId`,
re-authorizes on every click and streams the file with the reader's own token. No URL is created, and an
answer never stores one (plan §4.4, [ADR-0014](../decisions/0014-reader-access-to-cited-objects.md)).

Verification states are recorded per claim: deterministic binding
(`binding_passed` / `binding_failed`) then semantic entailment
(`supported` / `partial` / `unsupported` / `contradicted`) from a different model at or above the
expert's `minVerifierTier` (§12.1). When no verifier judged the claims (none configured, none
eligible, or an outage), only `source_fact` quotes are shown, every other claim is withheld, and the
answer is returned `partial` with the limitation shown, or refused if nothing is left (#549).
