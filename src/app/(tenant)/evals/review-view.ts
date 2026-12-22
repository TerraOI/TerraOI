import type { CaseReviewCase, CaseReviewDetail } from "@/components/evals/case-review";
import type { EvalCaseReview } from "@/platform/evals/eval-case-review";

/**
 * What the `/evals` pages and `POST /evals/decide` agree on (T-303): how a case from the review read
 * is shown, and when it cannot be decided. No I/O here.
 */

/** One answer for an unknown id, another tenant's case and one whose source is withheld (ADR-0016). */
export const NOT_AVAILABLE_MESSAGE =
  "This case is not available. It may not exist, its source may have been revoked or replaced, or you may not have access to it.";

/** Added to the read's own message for a case whose stored content it does not recognise. */
export const REDRAFT_ADVICE = "Reloading will not help: the case has to be drafted again.";

export interface DecisionBlock {
  code: "own_draft" | "already_decided";
  message: string;
}

/**
 * Why this member may not decide this case, or null. Any earlier decision blocks a second one, the
 * strict reading of the packet while #674 is open: `review_eval_case_v1` itself would overwrite it.
 */
export function decisionBlock(evalCase: EvalCaseReview, userId: string): DecisionBlock | null {
  if (evalCase.createdBy === userId) {
    return { code: "own_draft", message: "You drafted this case, so another reviewer must decide it." };
  }
  if (evalCase.status === "approved" || evalCase.latestReview !== null) {
    return { code: "already_decided", message: "This case already has a decision, so it cannot be decided again here." };
  }
  return null;
}

/** Answer points with nothing said about where they come from. Must-refuse cases still name a fixture. */
export function namesNoSource({ payload, expectedSourceVersionIds }: EvalCaseReview): boolean {
  return (
    (payload.expectedAnswerPoints ?? []).length > 0 &&
    (payload.expectedSource ?? "").trim() === "" &&
    expectedSourceVersionIds.length === 0
  );
}

const words = (value: string) => value.replaceAll("_", " ");
const yesNo = (value: boolean) => (value ? "yes" : "no");

/** The id is shown on its own line, so the marker F34 puts in the source text is left out of it. */
const VERSION_MARKER = /\s*"?source[\s_-]?version[\s_-]?id"?\s*[:=]\s*"?[0-9a-f-]*"?/gi;

function locator({ payload }: EvalCaseReview): string {
  const chunks = (payload.expectedEvidence ?? []).map(
    (entry) => `chunk ${entry.chunkId}, characters ${entry.span.startChar} to ${entry.span.endChar}`,
  );
  const text = (payload.expectedSource ?? "").replace(VERSION_MARKER, "").trim();
  return [text, ...chunks].filter((part) => part !== "").join("; ") || "None given.";
}

/** The rest of the stored content: a reviewer must not approve something the page did not show. */
function details(evalCase: EvalCaseReview): CaseReviewDetail[] {
  const { payload } = evalCase;
  const differs = (stored: string | undefined, shown: string) => (stored === shown ? undefined : stored);
  const rows: [string, string | readonly string[] | null | undefined][] = [
    ["Question in the case content", differs(payload.question, evalCase.question)],
    ["Case type in the case content", differs(payload.caseType, evalCase.caseType)],
    ["Data class in the case content", differs(payload.dataClass, evalCase.dataClass)],
    ["Expert in the case content", differs(payload.expertKey, evalCase.expertKey)],
    ["Pilot rating", payload.rating && words(payload.rating)],
    ["Pilot correction", payload.correction],
    ["Expected refusal", payload.expectedRefusalKey && words(payload.expectedRefusalKey)],
    ["Expected claim types", payload.expectedClaimTypes?.map(words)],
    ["Citation required", payload.citationRequired === undefined ? undefined : yesNo(payload.citationRequired)],
    ["Claims that make the answer wrong", payload.forbiddenClaims],
    ["Adversarial class", payload.adversarialClass && words(payload.adversarialClass)],
    ["Isolation bait", payload.isolationBait === undefined ? undefined : yesNo(payload.isolationBait)],
    ["Project scope", payload.projectScope],
    ["Fixtures", payload.expectedFixtures],
    ["Expected quotes", payload.expectedEvidence?.flatMap((entry) => entry.quotedText ?? [])],
  ];
  return rows.flatMap(([label, value]) => {
    const values = typeof value === "string" ? [value] : (value ?? []);
    return values.length === 0 ? [] : [{ label, values }];
  });
}

const DECISION_LABEL = { approve: "Approved", edit: "Edit requested", reject: "Rejected" } as const;

function latestReview({ latestReview: review }: EvalCaseReview, userId: string): CaseReviewCase["latestReview"] {
  if (review === null) return null;
  const { reason } = review.edits;
  return {
    summary: `${DECISION_LABEL[review.decision]} by ${review.reviewerId === userId ? "you" : "another reviewer"}`,
    reviewedAt: new Date(review.reviewedAt).toISOString(),
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

export function toCaseReviewCase(evalCase: EvalCaseReview, userId: string): CaseReviewCase {
  const { payload } = evalCase;
  const blocked = decisionBlock(evalCase, userId);
  return {
    id: evalCase.id,
    question: evalCase.question,
    expectedAnswerPoints: payload.expectedAnswerPoints ?? [],
    sourceVersion: evalCase.expectedSourceVersionIds.join(", ") || "None named.",
    locator: locator(evalCase),
    caseType: evalCase.caseType,
    dataClass: evalCase.dataClass,
    origin: evalCase.origin,
    expectedStatus: payload.expectedAnswerStatus ?? "Not given.",
    details: details(evalCase),
    latestReview: latestReview(evalCase, userId),
    ...(blocked === null ? {} : { decisionBlocked: blocked.message }),
  };
}
