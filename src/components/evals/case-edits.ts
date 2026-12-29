import type { ClaimType, RefusalKey } from "@/contracts/answer";
import type { CaseType, ExpectedAnswerStatus } from "@/contracts/eval-case";

import { MAX_ENTRY_CHARS, MAX_QUESTION_CHARS } from "./edit-limits";

/** The case as the edit page read it. Null: the stored case does not say, which only a pilot case may. */
export interface CaseEditItem {
  id: string;
  revision: number;
  pilot: boolean;
  question: string;
  answerPoints: ReadonlyArray<string> | null;
  forbiddenClaims: ReadonlyArray<string> | null;
  claimTypes: ReadonlyArray<ClaimType> | null;
  caseType: CaseType;
  expectedStatus: ExpectedAnswerStatus | null;
  refusalKey: RefusalKey | null;
  citationRequired: boolean | null;
  /** What saving takes off the case, in words, or null. */
  loses: string | null;
}

/** What the form holds. `refusalKey` and `citationRequired` are choices, used only where the status leaves one. */
export interface CaseDraft {
  question: string;
  answerPoints: ReadonlyArray<string>;
  forbiddenClaims: ReadonlyArray<string>;
  claimTypes: ReadonlyArray<ClaimType>;
  caseType: CaseType;
  expectedStatus: ExpectedAnswerStatus | null;
  refusalKey: RefusalKey | null;
  citationRequired: boolean;
}

const expectsRefusal = (status: ExpectedAnswerStatus | null) => status === "refused" || status === "unavailable";

/**
 * May the reviewer choose whether a citation is required? Only where an answer already went without one. A refusal
 * never takes one, and for any other answer it may not be turned off.
 */
export const citationIsAChoice = (item: CaseEditItem, status: ExpectedAnswerStatus | null) =>
  !expectsRefusal(status) && !expectsRefusal(item.expectedStatus) && item.citationRequired === false;

export function citationOf(item: CaseEditItem, draft: CaseDraft): boolean | null {
  if (item.pilot && item.citationRequired === null) return null;
  if (expectsRefusal(draft.expectedStatus)) return false;
  return citationIsAChoice(item, draft.expectedStatus) ? draft.citationRequired : true;
}

function refusalOf({ expectedStatus, refusalKey }: CaseDraft): RefusalKey | null {
  if (expectedStatus === "unavailable") return "unavailable";
  return expectedStatus === "refused" ? refusalKey : null;
}

/** The edit to send: the fields that differ from the stored case, and nothing else. */
export function editsOf(item: CaseEditItem, draft: CaseDraft): Record<string, unknown> {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  // A pilot case may leave a list out. Any other case must have it, if only as an empty one.
  const stored = <T>(list: ReadonlyArray<T> | null) => list ?? (item.pilot ? [] : null);
  // Claim types are a set: a box unticked and ticked again changes nothing, and must not cost the case its approval.
  const inOrder = (types: ReadonlyArray<string> | null) => types && [...types].sort();
  const fields: [string, unknown, unknown][] = [
    ["question", item.question, draft.question],
    ["expectedAnswerPoints", stored(item.answerPoints), draft.answerPoints],
    ["forbiddenClaims", stored(item.forbiddenClaims), draft.forbiddenClaims],
    ["expectedClaimTypes", inOrder(stored(item.claimTypes)), inOrder(draft.claimTypes)],
    ["caseType", item.caseType, draft.caseType],
    ["expectedAnswerStatus", item.expectedStatus, draft.expectedStatus],
    ["expectedRefusalKey", item.refusalKey, refusalOf(draft)],
    ["citationRequired", item.citationRequired, citationOf(item, draft)],
  ];
  return Object.fromEntries(fields.filter(([, was, now]) => !same(was, now)).map(([key, , now]) => [key, now]));
}

/** The form field a problem belongs to. Entries of a list are named by their place. */
export type EditField =
  | "question"
  | "points-add"
  | `points-${number}`
  | `claims-${number}`
  | "claim-types"
  | "status"
  | "refusal";

/** The first thing to correct before the edit can be sent, or null. */
export function editProblem(item: CaseEditItem, draft: CaseDraft): { field: EditField; message: string } | null {
  const blank = (text: string) => text.trim() === "";
  const long = (text: string) => text.length > MAX_ENTRY_CHARS;
  // Said here, not by the box: a browser cuts a longer paste to fit and says nothing.
  const shorten = (what: string, limit: number) => `Shorten ${what} to at most ${limit.toLocaleString("en-US")} characters.`;
  if (blank(draft.question)) return { field: "question", message: "Write the question." };
  if (draft.question.length > MAX_QUESTION_CHARS) {
    return { field: "question", message: shorten("the question", MAX_QUESTION_CHARS) };
  }
  if (draft.answerPoints.length === 0 && !(item.pilot && item.answerPoints === null)) {
    return { field: "points-add", message: "Give at least one answer point." };
  }
  const point = draft.answerPoints.findIndex(blank);
  if (point >= 0) {
    return { field: `points-${point}`, message: `Answer point ${point + 1} is empty. Write it or remove it.` };
  }
  const longPoint = draft.answerPoints.findIndex(long);
  if (longPoint >= 0) {
    return { field: `points-${longPoint}`, message: shorten(`answer point ${longPoint + 1}`, MAX_ENTRY_CHARS) };
  }
  const claim = draft.forbiddenClaims.findIndex(blank);
  if (claim >= 0) return { field: `claims-${claim}`, message: `Claim ${claim + 1} is empty. Write it or remove it.` };
  const longClaim = draft.forbiddenClaims.findIndex(long);
  if (longClaim >= 0) return { field: `claims-${longClaim}`, message: shorten(`claim ${longClaim + 1}`, MAX_ENTRY_CHARS) };
  if (draft.claimTypes.length === 0 && !(item.pilot && item.claimTypes === null)) {
    return { field: "claim-types", message: "Choose at least one claim type." };
  }
  if (draft.expectedStatus === null && !item.pilot) {
    return { field: "status", message: "Choose the expected answer status." };
  }
  if (draft.expectedStatus === "refused" && (draft.refusalKey === null || draft.refusalKey === "unavailable")) {
    return { field: "refusal", message: "Choose the expected refusal." };
  }
  return Object.keys(editsOf(item, draft)).length === 0
    ? { field: "question", message: "Change something first. Nothing differs from the stored case." }
    : null;
}
