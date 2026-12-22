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
export const UNRECOGNISED_ADVICE = "Reloading will not help. Report the case to your workspace administrator.";

export interface DecisionBlock {
  code: "own_draft" | "already_decided" | "edit_not_applied";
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
  if (evalCase.status !== "approved" && evalCase.latestReview?.decision === "edit") {
    return {
      code: "edit_not_applied",
      message: "An edit was requested for this case and has not been applied, so it cannot be decided here yet.",
    };
  }
  if (evalCase.status === "approved" || evalCase.latestReview !== null) {
    return { code: "already_decided", message: "This case already has a decision, so it cannot be decided again here." };
  }
  return null;
}

export interface ApprovalBlock {
  code: "answer_points_missing" | "source_missing" | "evidence_missing";
  message: string;
}

/**
 * Whether an approved copy of this case must carry bound evidence. `citationRequired` is a required
 * field of the format, but SQL stores drafts as given, so it can be missing. Missing counts as yes,
 * unless the expected status is refused or unavailable, where the format allows only no.
 */
function needsCitation({ payload }: EvalCaseReview): boolean {
  const refusal = payload.expectedAnswerStatus === "refused" || payload.expectedAnswerStatus === "unavailable";
  return payload.citationRequired ?? !refusal;
}

/**
 * Why this case may be rejected but not approved, or null. `EvalCase` refuses an approved case that
 * needs a citation and has no evidence, and nothing can attach evidence today (#674), so approving one
 * would only lock it. A pilot draft has no answer points or source by design (#102).
 */
export function approvalBlock(evalCase: EvalCaseReview): ApprovalBlock | null {
  const { payload, origin } = evalCase;
  const hasPoints = (payload.expectedAnswerPoints ?? []).length > 0;
  if (origin !== "pilot" && !hasPoints) {
    return { code: "answer_points_missing", message: "This case gives no expected answer points, so it cannot be approved." };
  }
  const namesSource = (payload.expectedSource ?? "").trim() !== "" || evalCase.expectedSourceVersionIds.length > 0;
  if (hasPoints && !namesSource) {
    return { code: "source_missing", message: "This case names no source for its answer points, so it cannot be approved." };
  }
  if (needsCitation(evalCase) && (payload.expectedEvidence ?? []).length === 0) {
    const need =
      payload.citationRequired === undefined
        ? "This case does not say whether its answer needs a citation, so it is treated as needing one"
        : "This case needs a citation";
    return {
      code: "evidence_missing",
      message: `${need}, and it has no evidence attached. Evidence cannot be attached here yet, so this case cannot be approved yet.`,
    };
  }
  return null;
}

const words = (value: string) => value.replaceAll("_", " ");
const yesNo = (value: boolean) => (value ? "yes" : "no");

/** SQL gives the ids in no useful order, so several are never listed apart from their own locators. */
function sourceVersion({ expectedSourceVersionIds: ids }: EvalCaseReview): string {
  if (ids.length > 1) return `${ids.length} versions, each shown below with its own locator.`;
  return ids[0] ?? "None named.";
}

/** The rest of the stored content: a reviewer must not approve something the page did not show. */
function details(evalCase: EvalCaseReview): CaseReviewDetail[] {
  const { payload } = evalCase;
  const differs = (stored: string | null | undefined, shown: string | null) => (stored === shown ? undefined : stored);
  const rows: [string, string | readonly string[] | null | undefined][] = [
    ["Case key", evalCase.caseKey],
    ["Expert", evalCase.expertKey],
    ["Case key in the case content", differs(payload.caseId, evalCase.caseKey)],
    ["Origin in the case content", differs(payload.origin, evalCase.origin)?.replaceAll("_", " ")],
    ["Status in the case content", differs(payload.status, evalCase.status)],
    ["Approver in the case content", differs(payload.approvedBy, evalCase.approvedBy)],
    ["Approval time in the case content", differs(payload.approvedAt, evalCase.approvedAt)],
    ["Question in the case content", differs(payload.question, evalCase.question)],
    ["Case type in the case content", differs(payload.caseType, evalCase.caseType)?.replaceAll("_", " ")],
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
    ["Drafted by", payload.draftedBy],
    ["Drafted on", payload.draftedOn],
    ["Format version", payload.schemaVersion?.toString()],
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
  const approval = approvalBlock(evalCase);
  return {
    id: evalCase.id,
    question: evalCase.question,
    expectedAnswerPoints: payload.expectedAnswerPoints ?? [],
    sourceVersion: sourceVersion(evalCase),
    // As stored: each version id marker stays beside the text it belongs to.
    locator: (payload.expectedSource ?? "").trim() || "None given.",
    evidence: (payload.expectedEvidence ?? []).map((entry) => ({
      locator: `Source version ${entry.sourceVersionId}, chunk ${entry.chunkId}, characters ${entry.span.startChar} to ${entry.span.endChar}`,
      ...(entry.quotedText === undefined ? {} : { quote: entry.quotedText }),
    })),
    caseType: evalCase.caseType,
    dataClass: evalCase.dataClass,
    origin: evalCase.origin,
    expectedStatus: payload.expectedAnswerStatus ?? "Not given.",
    details: details(evalCase),
    latestReview: latestReview(evalCase, userId),
    ...(blocked === null ? {} : { decisionBlocked: blocked.message }),
    ...(approval === null ? {} : { approvalBlocked: approval.message }),
  };
}
