# ADR-0030 A citation says when its passage comes from a saved answer

Status: **accepted** ([ruling on #1102](https://github.com/TerraOI/TerraOI/issues/1102), 2026-12-28; the owner can still change the wording or point 4) · Date: 2026-12-28 · Deciders: the supervisor; Lane 1 and Lane 2 (T-117, T-114)
Plan refs: §7.4, §8.2, §12.1; F15, F21
Related: [ADR-0008](0008-citation-span-unit-and-origin.md) (what a model may write in a citation), [ADR-0013](0013-knowledge-submission-payload.md) (what a saved submission holds)

## Context

A chat answer that was saved as knowledge is indexed like any document. Chat can then find the saved answer and the document it cites as two passages. Plan §7.4 says that a repeated model output does not count as an independent source, but neither the model nor the reader was told where such a passage comes from.

## Decision

1. **Saved answers and corrections are marked.** Both come from a chat run. A note that a person wrote is an independent source and gets no mark.
2. **The contract has one new, optional field:** `savedAnswer: true` on `ChunkEvidence`. It is left out for every other source, and `false` is refused, so there is one way to say each thing. An answer stored before the field existed still parses.
3. **The platform sets it, never a model.** Search reads it from the stored submission kind, and verifier pass 1 copies it from the passage to the citation, as it does with the authority. A model reply that contains the field is refused.
4. **Both are told.** The header of the passage tells the model. The reader sees "Saved answer, reviewed by a colleague" beside the source. The label names nobody, and it shows only where the reader sees the citation, which needs access to the source.
5. **Both passages stay in the search result.** The instruction tells the model that a saved answer and the documents it rests on count as one source. Leaving the saved answer out would hide a correction that the document does not have.

## Consequences

- **An old Worker cannot read a new answer.** `ChunkEvidence` refuses unknown keys. After a rollback to a Worker from before this field, a stored answer that cites a saved answer does not parse. Roll back only to a version that knows the field. The field therefore ships before the code that writes it.
- **Older answers get no label.** An answer that was stored before the build cites a saved answer without saying so. It is not rewritten.
- **The mark is about origin, not about quality.** It does not change ranking, access or authority.
- The rule that the two count as one source is an instruction to the model. No code counts sources, so nothing enforces it.

## Alternatives considered

- **Use the authority instead,** with a new value such as `saved_answer`. A reviewer sets the authority to say what kind of source it is, and a claim whose passages have different authorities is refused. A claim could then never cite a saved answer together with its document.
- **Tell only the model.** The reader could then still take the two for independent sources.
- **Look the mark up when the answer is shown.** This needs a second read for every answer, and the label could change after the reader has seen it.
- **Leave the saved answer out when its document is found too.** See decision 5.
