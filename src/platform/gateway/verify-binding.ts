import { Claim, type ChunkEvidence, type EvidenceRef } from "@/contracts/answer";
import type { DataClass } from "@/contracts/data-class";

/**
 * Verifier pass 1 (plan §12.1, "Deterministic binding (no model)"): prove that a citation is real —
 * the chunk was retrieved in this run, it belongs to the source version it claims, and the quoted
 * text occurs **verbatim** in that chunk version. Pass 1 then **derives the span** from the quote
 * (ADR-0008, decided on #95): a model cites a `chunkId` and the exact text, never an offset, and the
 * platform computes the locator. Nothing here reads meaning; that is pass 2 (T-215). The answer
 * schema itself is enforced by the frozen `Answer`/`Claim` contract, so this is the part a model can
 * still get wrong on purpose (an invented `chunkId` parses perfectly).
 *
 * Three rules bind the claim itself, not only its citations (supervisor ruling on #457/#458, #604):
 * - **A `source_fact` or a `record_fact` is its quote.** Its `text` must equal the `quotedText` of
 *   at least one of its chunk citations after whitespace normalization (runs of whitespace collapse
 *   to one space, ends trimmed; no case folding, no punctuation stripping). Anything else the
 *   composer says is an `inference` (plan §12.1: "Keep quoted source text distinct from
 *   interpretation"). A `record_fact` is held to the same rule (#604): relabelling a paraphrase
 *   `record_fact` does not carry it past pass 1.
 * - **Every claim cites something**, an `inference` included: one with no evidence is dropped here,
 *   as pass 2 already drops it, even though the frozen contract still parses one with a limitation.
 * - **A claim's `authority` is its chunk's, never the model's** (#604). Binding overwrites whatever
 *   the model wrote with the authority of the chunk cited, and rejects a claim whose cited chunks
 *   carry different authorities. A reviewer sets the authority of a source (#708).
 *
 * One reference that fails rejects the **whole claim**: a claim backed by one real and one invented
 * citation is not a mostly-true claim, it is an unverified one. The reasons are audit content (F40)
 * and never employee-visible text (§9.3) — the caller renders "some claims were withheld", not
 * these codes.
 */

/** A chunk retrieved in this run, authorized now, with the version its text belongs to. */
export interface RunEvidence {
  chunkId: string;
  sourceVersionId: string;
  text: string;
  dataClass: DataClass;
  /** The chunk's own authority, carried from the evidence pack (#604). Never the model's. */
  authority: string;
  /** The passage comes from a saved answer (ADR-0030). Never the model's statement either. */
  savedAnswer?: boolean;
}

/**
 * What a model may cite. The chunk variant is `ChunkEvidence` without `savedAnswer`, which only the
 * platform sets (ADR-0030), and without `span`: a model-authored
 * offset is not representable at this boundary, because "character offset" has two honest answers
 * (UTF-16 code units, as JavaScript measures `body_text`; and Postgres characters, as the database
 * counts it) and a quote taken from a rendered evidence pack matches neither. Pass 1 fills the span
 * in, so every `Claim`-typed consumer downstream sees the frozen contract's shape and nothing else.
 */
export type UnboundChunkCitation = Omit<ChunkEvidence, "span" | "savedAnswer">;
export type UnboundEvidenceRef = UnboundChunkCitation | Exclude<EvidenceRef, { kind: "chunk" }>;
export type UnboundClaim = Omit<Claim, "evidence"> & { evidence: readonly UnboundEvidenceRef[] };

export type BindingRejectReason =
  | "chunk_not_in_run"
  | "source_version_mismatch"
  | "quote_not_verbatim"
  | "evidence_kind_not_bound"
  | "no_evidence_bound"
  | "source_fact_not_quote"
  | "record_fact_not_quote"
  | "authority_disagreement"
  | "authority_unbound";
// `span_out_of_range` is gone: it had no producer left, because the only span in a bound claim is
// one pass 1 derived from text that is by construction inside the chunk. A reason no code path can
// choose is audit noise (the same rule #97 applied to the refusal vocabulary).

export interface RejectedClaim {
  claimId: string;
  /**
   * The claim exactly as it was returned, with `verificationStatus: "binding_failed"`, kept for the
   * run audit (F40): replay needs the citation the model actually made, including one that is not a
   * legal `EvidenceRef` yet.
   */
  claim: UnboundClaim & { verificationStatus: "binding_failed" };
  reasons: BindingRejectReason[];
}

export interface BindingResult {
  /** Claims that passed binding, each carrying the spans pass 1 derived (ADR-0008). */
  bound: Claim[];
  rejected: RejectedClaim[];
}

interface RefBinding {
  /** The citation with its derived span, when the reference is bindable at all. */
  ref?: EvidenceRef;
  reasons: BindingRejectReason[];
}

/** Whitespace normalization for the source_fact/record_fact text/quote rule (#457, #604); nothing else is folded. */
function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The cited document text a claim repeats, exactly as cited, or `undefined` when it repeats none.
 * Pass 1 lets a `source_fact` differ from its quote in whitespace; this gives the document's own form.
 */
export function quoteRepeatedBy(claim: Claim): string | undefined {
  const text = normalizeWs(claim.text);
  for (const ref of claim.evidence) {
    if (ref.kind === "chunk" && normalizeWs(ref.quotedText) === text) return ref.quotedText;
  }
  return undefined;
}

/** The claim types whose text must be one of their quotes, and the reason each fails with. */
function quoteRuleReason(type: Claim["type"]): BindingRejectReason | undefined {
  switch (type) {
    case "source_fact":
      return "source_fact_not_quote";
    case "record_fact":
      return "record_fact_not_quote";
    case "requirement":
    case "inference":
      return undefined;
    default: {
      const unreachable: never = type;
      return unreachable;
    }
  }
}

/** A chunk authority the frozen `Claim` contract can hold; anything else cannot be delivered. */
function chunkAuthority(chunk: RunEvidence): string | undefined {
  const parsed = Claim.shape.authority.safeParse(chunk.authority);
  return parsed.success ? parsed.data : undefined;
}

function bindRef(ref: UnboundEvidenceRef, evidence: Map<string, RunEvidence>): RefBinding {
  if (ref.kind !== "chunk") {
    // Record and form-field evidence needs the read-tool layer (§10.1: no tool calls in M1). It is
    // not "wrong", it is unboundable here, so it fails closed instead of passing unverified.
    return { reasons: ["evidence_kind_not_bound"] };
  }
  const chunk = evidence.get(ref.chunkId);
  if (chunk === undefined) return { reasons: ["chunk_not_in_run"] };
  if (chunk.sourceVersionId !== ref.sourceVersionId) return { reasons: ["source_version_mismatch"] };

  // `indexOf` searches the chunk body as stored: no normalization, no trimming, no case folding. A
  // quote the platform "cleaned up" first is not a verbatim quote (§4.5), and the offsets it returns
  // are UTF-16 code units — the unit `EvidenceSpan` promises, counted from the start of the body.
  const startChar = chunk.text.indexOf(ref.quotedText);
  if (startChar < 0) return { reasons: ["quote_not_verbatim"] };

  // First occurrence is a rule, not an accident: when a quote appears twice, either location shows
  // the same text, so the stored span and the highlight agree with each other either way. The
  // length is taken from the quote itself, so a quote crossing a non-BMP character (a surrogate
  // pair, which `.length` counts as 2) still slices back to exactly what was cited.
  return {
    ref: {
      ...ref,
      span: { startChar, endChar: startChar + ref.quotedText.length },
      ...(chunk.savedAnswer === true ? { savedAnswer: true as const } : {}),
    },
    reasons: [],
  };
}

export function bindClaimsToEvidence(
  claims: readonly UnboundClaim[],
  evidence: readonly RunEvidence[],
): BindingResult {
  const byChunkId = new Map(evidence.map((chunk) => [chunk.chunkId, chunk]));
  const bound: Claim[] = [];
  const rejected: RejectedClaim[] = [];

  for (const claim of claims) {
    const reasons = new Set<BindingRejectReason>();
    if (claim.evidence.length === 0) reasons.add("no_evidence_bound");
    const quoteReason = quoteRuleReason(claim.type);
    if (quoteReason !== undefined) {
      const quotes = claim.evidence.flatMap((ref) =>
        ref.kind === "chunk" ? [normalizeWs(ref.quotedText)] : [],
      );
      if (quotes.length > 0 && !quotes.includes(normalizeWs(claim.text))) {
        reasons.add(quoteReason);
      }
    }
    const boundRefs: EvidenceRef[] = [];
    const authorities = new Set<string>();
    for (const ref of claim.evidence) {
      const binding = bindRef(ref, byChunkId);
      for (const reason of binding.reasons) reasons.add(reason);
      if (binding.ref !== undefined && binding.ref.kind === "chunk") {
        boundRefs.push(binding.ref);
        const chunk = byChunkId.get(binding.ref.chunkId);
        const authority = chunk === undefined ? undefined : chunkAuthority(chunk);
        if (authority === undefined) reasons.add("authority_unbound");
        else authorities.add(authority);
      }
    }
    // #604: one claim speaks with one authority, the one its chunks carry.
    if (authorities.size > 1) reasons.add("authority_disagreement");
    const [authority] = authorities;

    if (reasons.size === 0 && authority !== undefined) {
      // The model's authority is overwritten: what is delivered is the cited chunk's (#604).
      bound.push({ ...claim, evidence: boundRefs, authority, verificationStatus: "binding_passed" });
    } else {
      // Unreachable: with no reason, at least one chunk bound and gave an authority. Kept so that
      // no path can deliver the model's authority.
      if (reasons.size === 0) reasons.add("authority_unbound");
      rejected.push({
        claimId: claim.id,
        claim: { ...claim, verificationStatus: "binding_failed" },
        reasons: [...reasons],
      });
    }
  }

  return { bound, rejected };
}
