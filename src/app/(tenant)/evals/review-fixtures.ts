/** Synthetic rows for this folder's tests, in the shape `get_eval_case_review_v2` returns. */
export const ORG = "11111111-1111-4111-8111-111111111111";
export const CASE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const VERSION_ID = "71000000-0000-4000-8000-000000000002";
export const REVIEWER = "00000000-0000-4000-8000-0000000000a2";
export const AUTHOR = "00000000-0000-4000-8000-0000000000a4";

export function listRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CASE_ID,
    case_key: "UAV-E012",
    expert_key: "uav-expert",
    status: "drafted",
    origin: "agent_drafted",
    case_type: "answerable",
    question: "Synthetic: how many passes were flown over grid four?",
    data_class: "client_confidential",
    approved_by: null,
    approved_at: null,
    created_by: AUTHOR,
    source_state: "current",
    ...overrides,
  };
}

export const EVIDENCE = {
  kind: "chunk",
  sourceVersionId: VERSION_ID,
  chunkId: "chunk-4",
  span: { startChar: 0, endChar: 9 },
};

/** What SQL returns once the source of an approved case is revoked or superseded: drafted, no approver. */
export const EARLIER_APPROVAL = {
  last_review_decision: "approve",
  last_review_edits: {},
  last_reviewer_id: AUTHOR,
  last_reviewed_at: "2026-12-01T10:00:00+00:00",
};

/** A case valid under `EvalCase` once approved: it needs a citation and has one bound. F34 drafts carry `expectedEvidence: []`. SQL approves it only with evidence chosen again (ADR-0018 §3). */
export function detailRow(overrides: Record<string, unknown> = {}) {
  return {
    ...listRow(),
    payload: {
      schemaVersion: 1,
      caseType: "answerable",
      projectScope: null,
      forbiddenClaims: [],
      isolationBait: false,
      adversarialClass: null,
      expectedFixtures: ["SYNTH-UAV-0002"],
      draftedBy: "synthetic drafter",
      draftedOn: "2026-11-06",
      expectedAnswerPoints: ["Two passes."],
      expectedClaimTypes: ["source_fact"],
      expectedAnswerStatus: "answered",
      expectedSource: `SYNTH-UAV-0002 page:1 sourceVersionId:${VERSION_ID}`,
      citationRequired: true,
      expectedEvidence: [EVIDENCE],
    },
    expected_source_version_ids: [VERSION_ID],
    revision: 3,
    last_review_decision: null,
    last_review_edits: null,
    last_reviewer_id: null,
    last_reviewed_at: null,
    ...overrides,
  };
}

/** A case that needs no citation and holds no evidence, so it is approved without any. */
export const NO_CITATION = { payload: { ...detailRow().payload, citationRequired: false, expectedEvidence: [] } };

/** A case that expects a refusal: it takes no evidence and names its source in `expectedSource` alone. */
export const REFUSAL = {
  case_type: "must_refuse",
  payload: {
    ...NO_CITATION.payload,
    caseType: "must_refuse",
    expectedAnswerStatus: "refused",
    expectedRefusalKey: "no_evidence",
  },
};

export const NEW_VERSION_ID = "71000000-0000-4000-8000-000000000211";
/** One row of `list_eval_case_current_sources_v1`. */
export const currentSourceRow = (overrides: Record<string, unknown> = {}) => ({
  source_version_id: NEW_VERSION_ID,
  file_name: "synthetic-survey.pdf",
  version_number: 2,
  data_class: "client_confidential",
  ...overrides,
});
