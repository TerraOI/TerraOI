import type { Answer } from "@/contracts/answer";

import { CASE_ID, detailRow, EARLIER_APPROVAL, VERSION_ID } from "./review-fixtures";

/** Synthetic rows for the marking tests, in the shape the marking reads return. */
export const RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const NEXT_CASE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";

export const RUN_ROW = {
  run_id: RUN_ID,
  expert_key: "uav-expert",
  expert_version: "1.0.0",
  finished_at: "2026-12-26T01:00:00+00:00",
  case_count: 40,
  unmarked_count: 3,
};

export const markingCaseRow = (overrides: Record<string, unknown> = {}) => ({
  case_id: CASE_ID,
  case_key: "UAV-E012",
  case_type: "answerable",
  question: "Synthetic: how many passes were flown over grid four?",
  marked_correct: null,
  unsupported_claims: null,
  marked_at: null,
  marked_by_caller: null,
  ...overrides,
});

export const MARKED = {
  marked_correct: false,
  unsupported_claims: 2,
  marked_at: "2026-12-26T02:00:00+00:00",
  marked_by_caller: true,
};

/** The case of `markingCaseRow` as the review read returns it: approved before the run. */
export const approvedCaseRow = (overrides: Record<string, unknown> = {}) =>
  detailRow({
    ...EARLIER_APPROVAL,
    status: "approved",
    approved_by: EARLIER_APPROVAL.last_reviewer_id,
    approved_at: EARLIER_APPROVAL.last_reviewed_at,
    ...overrides,
  });

export const ANSWER: Answer = {
  status: "partial",
  runId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  expertVersions: ["uav-expert@1.0.0"],
  corpusGenerations: [],
  asOf: "2026-12-26T00:00:00.000Z",
  summary: "Synthetic summary: two passes.",
  dataClass: "client_confidential",
  claims: [
    {
      id: "claim-1",
      type: "requirement",
      text: "Synthetic: fly <b>two</b> passes.",
      evidence: [
        { kind: "chunk", sourceVersionId: VERSION_ID, chunkId: "chunk-4", span: { startChar: 3, endChar: 20 }, quotedText: "Synthetic passage four." },
      ],
      authority: "company_policy",
      verificationStatus: "partial",
      limitations: ["Synthetic limitation."],
    },
  ],
  unknowns: ["Synthetic unknown."],
  conflicts: ["Synthetic conflict."],
  truncation: ["Synthetic truncation."],
};
