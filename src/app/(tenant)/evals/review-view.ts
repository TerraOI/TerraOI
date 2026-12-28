import { z } from "zod";

import type { CaseEditItem } from "@/components/evals/case-edits";
import type { CaseReviewCase, CaseReviewDetail } from "@/components/evals/case-review";
import { SOURCE_STATE_LABEL } from "@/components/evals/labels";
import { EvalCase } from "@/contracts/eval-case";
import type { CurrentCaseSource } from "@/platform/evals/approve-again";
import type { EvalCaseReview, EvalCaseSourceState, ReviewedEvalCasePayload } from "@/platform/evals/eval-case-review";
import { exportedCaseToEvalCaseJson } from "@/platform/evals/export-approved-cases";

/**
 * What the `/evals` pages and `POST /evals/decide` agree on (T-303): how a case from the review read
 * is shown, and when it cannot be decided. No I/O here.
 */

/** One answer for an unknown id, another tenant's case and one whose source is withheld (ADR-0016). */
export const NOT_AVAILABLE_MESSAGE =
  "This case is not available. It may not exist, its source may have been revoked, or you may not have access to it.";

/** Added to the read's own message for a case whose stored content it does not recognise. */
export const UNRECOGNISED_ADVICE = "Reloading will not help. Report the case to your workspace administrator.";

export interface DecisionBlock {
  code: "own_draft" | "already_decided";
  message: string;
}
export interface EditBlock {
  code: DecisionBlock["code"] | "source_not_current";
  message: string;
}

const SOURCE_CHANGED = "the source of the case has changed since";

/**
 * The states in which SQL returns a case for review and `review_eval_case_v2` refuses to approve it
 * (ADR-0016, ADR-0018): why it cannot be approved, and why an earlier approval no longer counts. The
 * evidence may never have held on a draft, so its sentences do not say what changed.
 */
const RETURNED: Record<Exclude<EvalCaseSourceState, "none" | "current">, { refusal: string; lapsed: string }> = {
  revoked: { refusal: "The source of this case was revoked, so it cannot be approved.", lapsed: SOURCE_CHANGED },
  superseded: {
    refusal: "The source of this case was replaced by a newer version, so it cannot be approved as it is.",
    lapsed: SOURCE_CHANGED,
  },
  evidence_outdated: {
    refusal:
      "The evidence attached to this case does not hold now, so it cannot be approved as it is. The data class of its source may have been raised.",
    lapsed: "the evidence attached to the case does not hold now",
  },
};

const returnedForReview = ({ sourceState }: EvalCaseReview) =>
  sourceState === "none" || sourceState === "current" ? null : RETURNED[sourceState];

/**
 * Why this member may not decide this case, or null: the rule of `eval_case_open_for_evidence` (#674). A
 * rejection is final. An approval is closed while it counts; once it does not, SQL returns the case as drafted.
 */
export function decisionBlock(evalCase: EvalCaseReview, userId: string): DecisionBlock | null {
  if (evalCase.createdBy === userId) {
    return { code: "own_draft", message: "You drafted this case, so you cannot decide it." };
  }
  if (evalCase.status === "approved") {
    return { code: "already_decided", message: "This case is already approved. To decide it again, edit it first." };
  }
  if (evalCase.latestReview?.decision === "reject") {
    return { code: "already_decided", message: "This case was rejected. A rejection is final." };
  }
  return null;
}

/**
 * Why this member may not edit this case, or null (#674). An approved case can be edited; that is how it is opened
 * again. A replaced source does not stop an edit. A revoked one does.
 */
export function editBlock(evalCase: EvalCaseReview, userId: string): EditBlock | null {
  const blocked = decisionBlock({ ...evalCase, status: "drafted" }, userId);
  if (blocked !== null) return blocked;
  if (evalCase.sourceState !== "revoked") return null;
  return { code: "source_not_current", message: "The source of this case was revoked, so it cannot be edited." };
}

export interface ApprovalBlock {
  code:
    | "source_not_current"
    | "answer_points_missing"
    | "source_missing"
    | "citation_flag_wrong"
    | "evidence_missing"
    | "takes_no_evidence"
    | "not_approved_again"
    | "invalid_when_approved";
  message: string;
}

const FIELD_WORDS: Record<keyof ReviewedEvalCasePayload, string> = {
  schemaVersion: "format version",
  caseId: "case key",
  expertKey: "expert",
  status: "status",
  origin: "origin",
  caseType: "case type",
  question: "question",
  expectedAnswerPoints: "expected answer points",
  expectedClaimTypes: "expected claim types",
  expectedAnswerStatus: "expected answer status",
  citationRequired: "whether a citation is required",
  dataClass: "data class",
  projectScope: "project scope",
  forbiddenClaims: "claims that make the answer wrong",
  isolationBait: "isolation bait",
  adversarialClass: "adversarial class",
  expectedSource: "expected source",
  expectedFixtures: "fixtures",
  expectedEvidence: "attached evidence",
  expectedRefusalKey: "expected refusal",
  approvedBy: "approver",
  approvedAt: "approval time",
  draftedBy: "who drafted it",
  draftedOn: "drafting date",
  rating: "pilot rating",
  correction: "pilot correction",
};

/**
 * The fields `EvalCase` would reject if this case were approved: the export's own mapping, so the
 * columns win over the payload, with a stand-in approver and time. `quotedText` is left out because
 * the contract refuses it in a case file although a stored row may carry it.
 */
function faultsWhenApproved(evalCase: EvalCaseReview): Set<string> {
  const { payload } = evalCase;
  const approved = exportedCaseToEvalCaseJson({
    id: evalCase.id,
    caseKey: evalCase.caseKey,
    expertKey: evalCase.expertKey,
    origin: evalCase.origin,
    question: evalCase.question,
    dataClass: evalCase.dataClass,
    approvedBy: "stand-in-approver",
    approvedAt: "2026-01-01T00:00:00.000Z",
    payload: {
      ...payload,
      expectedEvidence: payload.expectedEvidence?.map(({ kind, sourceVersionId, chunkId, span }) => ({
        kind,
        sourceVersionId,
        chunkId,
        span,
      })),
    },
  });
  const parsed = EvalCase.safeParse(approved);
  if (parsed.success) return new Set();
  return new Set(
    parsed.error.issues.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : [String(issue.path[0])])),
  );
}

/** Whether the approval with evidence takes this kind of case (ADR-0018 §2, check 3). */
function takesEvidence({ origin, caseType, payload: { expectedAnswerStatus: status } }: EvalCaseReview): boolean {
  if (origin === "pilot" || caseType === "must_refuse" || caseType === "out_of_scope") return false;
  return status !== "refused" && status !== "unavailable";
}

/**
 * Whether `approve_eval_case_again_v1` takes this case (ADR-0018 section 4): one that takes no evidence, after its
 * source was replaced or its class raised.
 */
export function approvesAgain(evalCase: EvalCaseReview): boolean {
  const { sourceState, payload } = evalCase;
  return (
    (sourceState === "superseded" || sourceState === "evidence_outdated") &&
    !takesEvidence(evalCase) &&
    payload.citationRequired !== true &&
    (payload.expectedEvidence ?? []).length === 0
  );
}

/** Why this case cannot be approved for the current versions of its source, or null. */
export function approvalAgainBlock(evalCase: EvalCaseReview): ApprovalBlock | null {
  if (approvesAgain(evalCase)) return approvalBlock({ ...evalCase, sourceState: "current" });
  return (
    approvalBlock(evalCase) ?? {
      code: "not_approved_again",
      message: "The source of this case did not change, so it is approved the ordinary way. Reload the page.",
    }
  );
}

/** What the approval writes itself, in a form the contract accepts, so that only the rest is judged. */
const WRITTEN_BY_APPROVAL: Pick<ReviewedEvalCasePayload, "expectedEvidence" | "projectScope"> = {
  expectedEvidence: [
    {
      kind: "chunk",
      sourceVersionId: "00000000-0000-4000-8000-000000000000",
      chunkId: "stand-in",
      span: { startChar: 0, endChar: 1 },
    },
  ],
  projectScope: null,
};

const isKnownField = (field: string): field is keyof typeof FIELD_WORDS => Object.hasOwn(FIELD_WORDS, field);
const fieldWords = (fields: ReadonlyArray<string>) =>
  fields.map((field) => (isKnownField(field) ? FIELD_WORDS[field] : "another field")).join(", ");

/**
 * Why this case may be rejected but not approved, or null; the page and the handler both ask this.
 * Approving a case the contract refuses would only lock it. The contract decides for every case that
 * can be exported. A pilot draft never is, and has no answer points, source or evidence by design
 * (#102), so neither the contract nor the evidence rule applies to it (owner's ruling, 2026-12-22).
 * The checks before that still do: a returned case, answer points without a source, and a
 * citation mark on a refusal. Only a hand-made pilot payload can fail those.
 *
 * `withEvidence` asks about an approval that brings its own evidence. That one also takes a case whose
 * source was replaced or whose evidence no longer holds.
 */
export function approvalBlock(evalCase: EvalCaseReview, withEvidence = false): ApprovalBlock | null {
  const { payload } = evalCase;
  const returned = returnedForReview(evalCase);
  if (returned !== null && (!withEvidence || evalCase.sourceState === "revoked")) return { code: "source_not_current", message: returned.refusal };
  const pilot = evalCase.origin === "pilot";
  const hasPoints = (payload.expectedAnswerPoints ?? []).length > 0;
  if (!pilot && !hasPoints) {
    return { code: "answer_points_missing", message: "This case gives no expected answer points, so it cannot be approved." };
  }
  const namesSource = (payload.expectedSource ?? "").trim() !== "" || evalCase.expectedSourceVersionIds.length > 0;
  if (hasPoints && !namesSource) {
    return { code: "source_missing", message: "This case names no source for its answer points, so it cannot be approved." };
  }
  const refusal = payload.expectedAnswerStatus === "refused" || payload.expectedAnswerStatus === "unavailable";
  if (refusal && payload.citationRequired === true) {
    return {
      code: "citation_flag_wrong",
      message: `This case expects the answer to be ${payload.expectedAnswerStatus}, but it is marked as requiring a citation. That mark is wrong for such a case, so it cannot be approved.`,
    };
  }

  if (pilot) return null;
  const faults = faultsWhenApproved(
    withEvidence ? { ...evalCase, payload: { ...payload, ...WRITTEN_BY_APPROVAL } } : evalCase,
  );
  // `review_eval_case_v2` checks no evidence, so it refuses a case that needs or already holds some (ADR-0018 §3).
  const needsEvidence = payload.citationRequired === true || (payload.expectedEvidence ?? []).length > 0;
  if (!withEvidence && needsEvidence && [...faults].every((field) => field === "expectedEvidence")) {
    return takesEvidence(evalCase)
      ? {
          code: "evidence_missing",
          message: "This case is approved together with the passages that support it. Choose the evidence first.",
        }
      : {
          code: "takes_no_evidence",
          message:
            "This case expects no answer from a document, but it requires a citation or holds evidence, so it cannot be approved.",
        };
  }
  if (faults.size === 0) return null;
  return {
    code: "invalid_when_approved",
    message: `This case cannot be approved as it is stored. It has a problem in at least these parts, which are missing, not allowed, or do not fit the rest of the case: ${fieldWords([...faults])}.`,
  };
}

/**
 * Why no evidence can be chosen for this case, or null: what `approve_eval_case_with_evidence_v2` refuses
 * before it looks at a quote (ADR-0018 §2, checks 3 and 4), and what the contract would refuse afterwards.
 * A case whose source was replaced, or whose evidence no longer holds, does take new evidence.
 */
export function evidenceBlock(evalCase: EvalCaseReview, userId: string): DecisionBlock | ApprovalBlock | null {
  const decided = decisionBlock(evalCase, userId);
  if (decided !== null) return decided;
  if (evalCase.sourceState !== "revoked" && !takesEvidence(evalCase)) {
    return {
      code: "takes_no_evidence",
      message:
        evalCase.origin === "pilot"
          ? "This case comes from pilot feedback, so it takes no evidence."
          : "This case expects no answer from a document, so it takes no evidence.",
    };
  }
  return approvalBlock(evalCase, true);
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

/** What `review_eval_case_v2` records of an edit, by field: the old and the new value. */
const ChangedFields = z.record(z.string(), z.unknown());
const DECISION_LABEL = { approve: "Approved", edit: "Edited", reject: "Rejected" } as const;

function latestReview(evalCase: EvalCaseReview, userId: string): CaseReviewCase["latestReview"] {
  const { latestReview: review } = evalCase;
  if (review === null) return null;
  const { reason } = review.edits;
  const changed = review.decision === "edit" ? Object.keys(ChangedFields.catch({}).parse(review.edits.changes)) : [];
  const raised = evalCase.sourceState === "evidence_outdated" && approvesAgain(evalCase);
  const reasonLapsed = raised ? "the data class of its source is now higher" : returnedForReview(evalCase)?.lapsed;
  const lapsed = review.decision === "approve" ? reasonLapsed : undefined;
  return {
    summary: `${DECISION_LABEL[review.decision]} by ${review.reviewerId === userId ? "you" : "another reviewer"}`,
    reviewedAt: new Date(review.reviewedAt).toISOString(),
    ...(typeof reason === "string" ? { reason } : {}),
    ...(changed.length === 0 ? {} : { note: `Changed: ${fieldWords(changed)}.` }),
    ...(lapsed === undefined ? {} : { note: `This approval no longer counts, because ${lapsed}.` }),
  };
}

const NO_CURRENT_SOURCE: ApprovalBlock = {
  code: "source_not_current",
  message: "The source of this case has no published version that you can read, so it cannot be approved now.",
};

/** `current` holds the versions published now, read for a case that `approvesAgain`. */
export function toCaseReviewCase(
  evalCase: EvalCaseReview,
  userId: string,
  current: ReadonlyArray<CurrentCaseSource> | null = null,
): CaseReviewCase {
  const { payload } = evalCase;
  const blocked = decisionBlock(evalCase, userId);
  const offered = blocked === null && approvesAgain(evalCase) ? current : null;
  const approval =
    offered === null ? approvalBlock(evalCase) : offered.length === 0 ? NO_CURRENT_SOURCE : approvalAgainBlock(evalCase);
  return {
    id: evalCase.id,
    revision: evalCase.revision,
    question: evalCase.question,
    expectedAnswerPoints: payload.expectedAnswerPoints ?? [],
    sourceVersion: sourceVersion(evalCase),
    sourceState: SOURCE_STATE_LABEL[evalCase.sourceState],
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
    ...(offered === null || approval !== null
      ? {}
      : {
          currentSources: offered.map(({ sourceVersionId, fileName, versionNumber, dataClass }) => ({
            sourceVersionId,
            name: `${fileName ?? "Document without a file name"}, version ${versionNumber}`,
            dataClass,
          })),
        }),
    ...(editBlock(evalCase, userId) === null ? { editHref: `/evals/${evalCase.id}/edit` } : {}),
    ...(evidenceBlock(evalCase, userId) === null ? { evidenceHref: `/evals/${evalCase.id}/evidence` } : {}),
  };
}

export function toCaseEditItem(evalCase: EvalCaseReview): CaseEditItem {
  const { payload } = evalCase;
  const loses = [
    ...(evalCase.status === "approved" ? ["its approval"] : []),
    ...((payload.expectedEvidence ?? []).length > 0 ? ["its evidence"] : []),
  ];
  return {
    id: evalCase.id,
    revision: evalCase.revision,
    pilot: evalCase.origin === "pilot",
    question: evalCase.question,
    answerPoints: payload.expectedAnswerPoints ?? null,
    forbiddenClaims: payload.forbiddenClaims ?? null,
    claimTypes: payload.expectedClaimTypes ?? null,
    caseType: evalCase.caseType,
    expectedStatus: payload.expectedAnswerStatus ?? null,
    refusalKey: payload.expectedRefusalKey ?? null,
    citationRequired: payload.citationRequired ?? null,
    loses: loses.length === 0 ? null : loses.join(" and "),
  };
}
