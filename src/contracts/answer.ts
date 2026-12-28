import { z } from "zod";

import { DataClass } from "./data-class";
import { OpaqueId, VersionTag } from "./keys";

/**
 * Answer and evidence contract (plan §12.1).
 *
 * Deterministic binding (verifier pass 1) proves the IDs and spans exist; semantic entailment
 * (pass 2) is recorded in `verificationStatus`. Provider names, model ids and signed URLs are
 * deliberately unrepresentable here: they belong to the run audit and to freshly re-authorized
 * citation access (§4.4, F24).
 */
export const ClaimType = z.enum(["source_fact", "requirement", "record_fact", "inference"]);
export type ClaimType = z.infer<typeof ClaimType>;

export const VerificationStatus = z.enum([
  "unverified",
  "binding_passed",
  "binding_failed",
  "supported",
  "partial",
  "unsupported",
  "contradicted",
]);
export type VerificationStatus = z.infer<typeof VerificationStatus>;

/**
 * Which refusal sentence the run actually showed, drawn from the four templates an expert definition
 * is required to state (`expert-definition.ts` → `refusalTemplates`).
 *
 * ADR-0009 (#97). The rule this exists to make expressible: **every refusal sentence a user sees has
 * to be true for the code path that chose it.** "I could not find that in the documents you can
 * access" is false once findings were handed to the composer and none of them survived (review
 * finding B4 on #56/#58). Recording the key rather than only the prose is also what lets an eval case
 * score the refusal — T-312's `expectedRefusalKey` compares against this field, not against a
 * sentence an expert may reword between releases.
 */
export const RefusalKey = z.enum(["no_evidence", "insufficient_support", "out_of_scope", "unavailable"]);
export type RefusalKey = z.infer<typeof RefusalKey>;

/**
 * A character span inside one specific chunk version, used for verbatim quote checks (F21).
 *
 * **Unit and origin are both fixed** (ADR-0008, decided on #95): the offsets count **UTF-16 code
 * units** — exactly what JavaScript `.length` and `.slice()` count — and they count from the start
 * of that chunk version's `knowledge_chunks.body_text`. Never from a rendered evidence pack, a
 * prompt, or a citation display. This is deliberate: every M1 producer and consumer of a span is
 * JavaScript in the Worker, so a missed conversion helper cannot drift the locator, and a quote
 * crossing a non-BMP character (a surrogate pair) slices back to itself on both sides.
 *
 * SQL does not compute one for an answer. A database function such as `search_corpus_v1` or
 * `exact_lookup_v1` returns text; the Worker fills this field (pass 1 derives it, see
 * `src/platform/gateway/verify-binding.ts`). The one exception is `approve_eval_case_with_evidence_v1`,
 * which derives the span of an approved eval case in the same unit (ADR-0018 amends ADR-0008). A span the model authored is not representable here,
 * because the compose candidate schema carries no span at all.
 */
const EvidenceSpan = z
  .strictObject({
    startChar: z.number().int().nonnegative(),
    endChar: z.number().int().nonnegative(),
  })
  .refine((span) => span.endChar >= span.startChar, {
    message: "endChar must not precede startChar",
  });

/**
 * The span is platform-filled; `quotedText` is **required**, because after ADR-0008 it is the thing
 * being verified: pass 1 locates it verbatim in the chunk body and derives the span from the first
 * exact occurrence. A citation with a locator and no quote is no longer expressible.
 */
export const ChunkEvidence = z.strictObject({
  kind: z.literal("chunk"),
  sourceVersionId: z.uuid(),
  chunkId: OpaqueId,
  span: EvidenceSpan,
  quotedText: z.string().min(1).max(4000),
  // The passage comes from an answer or a correction that was saved as knowledge, so it is not a source
  // independent of the documents it cites (plan §7.4, ADR-0030). Set by the platform, never by a model.
  // Left out for every other source.
  savedAnswer: z.literal(true).optional(),
});
export type ChunkEvidence = z.infer<typeof ChunkEvidence>;

export const RecordEvidence = z.strictObject({
  kind: z.literal("record"),
  toolCallId: OpaqueId,
  recordType: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
  recordId: OpaqueId,
  recordVersion: z.number().int().positive(),
  observedAt: z.iso.datetime(),
});

export const FormFieldEvidence = z.strictObject({
  kind: z.literal("form_field"),
  submissionId: z.uuid(),
  fieldPath: z.string().min(1).max(256),
  templateVersion: VersionTag,
});

export const EvidenceRef = z.discriminatedUnion("kind", [
  ChunkEvidence,
  RecordEvidence,
  FormFieldEvidence,
]);
export type EvidenceRef = z.infer<typeof EvidenceRef>;

export const Claim = z
  .strictObject({
    id: OpaqueId,
    text: z.string().min(1).max(8000),
    type: ClaimType,
    evidence: z.array(EvidenceRef),
    // Service-specific authority taxonomy (plan §7.1): a vendor manual is not company policy.
    authority: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    verificationStatus: VerificationStatus,
    limitations: z.array(z.string().min(1).max(1000)).default([]),
  })
  .superRefine((claim, ctx) => {
    if (claim.evidence.length === 0) {
      if (claim.type !== "inference") {
        ctx.addIssue({
          code: "custom",
          path: ["evidence"],
          message: `a ${claim.type} claim needs at least one evidence reference (§12.1)`,
        });
      } else if (claim.limitations.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["limitations"],
          message: "an inference without evidence must state its limitation (§12.1)",
        });
      }
    }
  });
export type Claim = z.infer<typeof Claim>;

export const Answer = z
  .strictObject({
    status: z.enum(["answered", "partial", "refused", "unavailable"]),
    // Which template filled `summary` when no answer reached the employee. Paired with `status` in the
    // refinement below: present exactly when `status` is `refused` or `unavailable` (ADR-0009).
    refusalKey: RefusalKey.optional(),
    runId: z.uuid(),
    expertVersions: z.array(z.string().min(1).max(160)),
    corpusGenerations: z.array(z.number().int().positive()),
    asOf: z.iso.datetime(),
    summary: z.string().min(1).max(8000),
    // Highest class among the answer's dependencies (§6.2); drives retention and export.
    dataClass: DataClass,
    claims: z.array(Claim),
    // Mandatory: an empty list means "we checked and there is nothing unknown" (§12.1).
    unknowns: z.array(z.string().min(1).max(1000)),
    conflicts: z.array(z.string().min(1).max(1000)).default([]),
    truncation: z.array(z.string().min(1).max(1000)).default([]),
    gateResult: z.string().min(1).max(2000).optional(),
    handoff: z.string().min(1).max(2000).optional(),
    draftId: OpaqueId.optional(),
  })
  .superRefine((answer, ctx) => {
    // Issue #16 N2: an `answered` result has to be grounded in something the platform can prove.
    // `claims.length > 0` was not enough — an answer made only of unevidenced inferences parsed.
    // The claim must also not be an `inference`, because an inference is by definition the part of
    // the answer that carries no evidence (§12.1, and AGENTS.md §4.5 "no unverified factual text").
    const grounded = answer.claims.some((claim) => claim.type !== "inference" && claim.evidence.length > 0);
    if (answer.status === "answered" && !grounded) {
      ctx.addIssue({
        code: "custom",
        path: ["claims"],
        message: "status 'answered' requires at least one non-inference claim with evidence (§12.1)",
      });
    }

    // ADR-0009 (#97 / #137 / #151 B1 ruling): refusalKey ↔ status coherence.
    // - a refusal that does not say which sentence it used cannot be replayed, scored, or audited;
    // - a refusal key on an answer the employee received would describe a sentence nobody was shown;
    // - the first three keys surface only as `refused`; `unavailable` ⇔ status `unavailable`.
    const refused = answer.status === "refused" || answer.status === "unavailable";
    if (refused && answer.refusalKey === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["refusalKey"],
        message: "a refused or unavailable answer must name the sentence it showed (ADR-0009)",
      });
    }
    if (!refused && answer.refusalKey !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["refusalKey"],
        message: `refusalKey is set only when status is refused or unavailable, not '${answer.status}' (ADR-0009)`,
      });
    }
    if (answer.refusalKey !== undefined) {
      const key = answer.refusalKey;
      const statusOk =
        key === "unavailable"
          ? answer.status === "unavailable"
          : answer.status === "refused";
      if (!statusOk) {
        ctx.addIssue({
          code: "custom",
          path: ["refusalKey"],
          message: "refusalKey does not match status",
        });
      }
    }
  });
export type Answer = z.infer<typeof Answer>;
