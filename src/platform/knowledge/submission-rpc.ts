import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import {
  CreateKnowledgeSubmissionRequest,
  ReviewKnowledgeSubmissionRequest,
  type KnowledgeSubmissionKind,
} from "@/contracts/knowledge-submission";
import {
  withTenantRpc,
  type BackendFailureReason,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

/**
 * Typed client for T-302b F15 RPCs (FAQ-0011, ADR-0013).
 *
 * Every call goes through `withTenantRpc`: `p_organisation_id` comes only from `TenantContext`.
 */

const UUID = z.uuid();

export interface SubmissionRpcDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret or
   * privileged key; an empty or missing value is refused by `withTenantRpc` with no request.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

export type SubmissionRpcFailureKind =
  | "validation"
  | "tenancy"
  | "constraint"
  | "rejected"
  | "audience_refused"
  | "retry_id_reused"
  | "identical_note"
  | "backend_failure"
  | "not_configured";

/**
 * FAQ-0018 refusal codes: the closed set `20261203216000_submission_audience_containment.sql`
 * returns in `refused_reason` and raises as the submit's DETAIL (with SQLSTATE 23514).
 */
export const SUBMISSION_AUDIENCE_REFUSED_REASONS = ["sources_span_projects", "audience_wider_than_sources"] as const;
export type SubmissionAudienceRefusedReason = (typeof SUBMISSION_AUDIENCE_REFUSED_REASONS)[number];

export type SubmissionRpcFailure =
  | { ok: false; kind: Exclude<SubmissionRpcFailureKind, "audience_refused">; message: string }
  | { ok: false; kind: "audience_refused"; reason: SubmissionAudienceRefusedReason; message: string };

export type SubmissionIdOutcome = { ok: true; id: string } | SubmissionRpcFailure;

export const SAFE_SUBMISSION_RPC_MESSAGE: Record<SubmissionRpcFailureKind, string> = {
  validation: "Check the fields and try again.",
  tenancy: "You do not have permission to perform this action in this workspace.",
  constraint: "That change could not be applied. The target may not exist in this workspace.",
  rejected: "The change could not be applied. It may already have been made.",
  audience_refused: "This answer cannot be saved to that audience. Choose one the cited sources allow.",
  retry_id_reused: "This was not saved. Please submit it again as a new save.",
  identical_note: "An identical note is already in this collection.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
  not_configured: "The service is temporarily unavailable. Please try again.",
};

function mapBackendFailure(reason: BackendFailureReason): SubmissionRpcFailure {
  switch (reason) {
    case "rejected":
      return { ok: false, kind: "rejected", message: SAFE_SUBMISSION_RPC_MESSAGE.rejected };
    case "transport":
    case "timeout":
    case "server_error":
    case "invalid_response":
      return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
    }
  }
}

const RefusedReason = z.enum(SUBMISSION_AUDIENCE_REFUSED_REASONS);

/**
 * The submit's FAQ-0018 refusals: SQLSTATE 23514 **and** a DETAIL from the closed set. The class
 * refusal is also 23514 but carries no DETAIL, so it is never read as an audience refusal, and
 * neither is any other DETAIL. `undefined` means "not an audience refusal": keep the usual mapping.
 */
export function classifySubmitAudienceRefusal(failure: {
  sqlstate?: string | undefined;
  detail?: unknown;
}): SubmissionRpcFailure | undefined {
  if (failure.sqlstate !== "23514") return undefined;
  const reason = RefusedReason.safeParse(failure.detail);
  if (!reason.success) return undefined;
  return {
    ok: false,
    kind: "audience_refused",
    reason: reason.data,
    message: SAFE_SUBMISSION_RPC_MESSAGE.audience_refused,
  };
}

export function mapTenantRpcFailure(failure: TenantRpcFailure): SubmissionRpcFailure {
  switch (failure.kind) {
    case "tenancy":
      return { ok: false, kind: "tenancy", message: SAFE_SUBMISSION_RPC_MESSAGE.tenancy };
    case "not_configured":
      return { ok: false, kind: "not_configured", message: SAFE_SUBMISSION_RPC_MESSAGE.not_configured };
    case "backend_failure":
      // "No such row in this organisation": the same answer for an unknown id and another
      // organisation's id, because the RPC raises the same code for both.
      if (failure.sqlstate === "P0002") {
        return { ok: false, kind: "constraint", message: SAFE_SUBMISSION_RPC_MESSAGE.constraint };
      }
      return mapBackendFailure(failure.reason);
    default: {
      const _exhaustive: never = failure;
      void _exhaustive;
      return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
    }
  }
}

function parseUuidReturn(data: unknown): SubmissionIdOutcome {
  const parsed = UUID.safeParse(data);
  if (!parsed.success) {
    return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
  }
  return { ok: true, id: parsed.data };
}

export interface SubmitKnowledgeInput {
  context: TenantContext;
  accessToken: string;
  collectionId: string;
  kind: KnowledgeSubmissionKind;
  proposedText: string;
  contextDataClass: string;
  citedSourceVersionIds?: string[];
  agentRunId?: string | null;
  reviewBy?: string | null;
  /** One id per save attempt (#835, ADR-0020). The same id on a retry returns the stored submission. */
  retryId?: string | null;
}

export interface ReviewSubmissionInput {
  context: TenantContext;
  accessToken: string;
  submissionId: string;
  decision: "approve" | "reject";
  reason?: string | null;
}

export interface WithdrawSubmissionInput {
  context: TenantContext;
  accessToken: string;
  submissionId: string;
}

export interface SubmissionAudiencesInput {
  context: TenantContext;
  accessToken: string;
  /**
   * FAQ-0025: for an `answer` or `correction`, the run the answer came from. The server derives the
   * cited set from that run's evidence and refuses (22023) a run that is not the caller's answered
   * or partial run, or a cited id outside it. Absent for a note, whose citations are its own.
   */
  agentRunId?: string | null;
  /**
   * A note's own citations. For an answer or correction the server derives them from `agentRunId`
   * (FAQ-0025); an id sent here must lie inside that run's evidence.
   */
  citedSourceVersionIds?: string[];
}

/** One collection the caller may submit into, with the server's containment decision (FAQ-0018). */
export type SubmissionAudience = {
  collectionId: string;
  collectionName: string;
  /** `null` = tenant-wide. */
  projectId: string | null;
} & ({ allowed: true } | { allowed: false; refusedReason: SubmissionAudienceRefusedReason });

export type SubmissionAudiencesOutcome = { ok: true; audiences: SubmissionAudience[] } | SubmissionRpcFailure;

const CitedSourceVersionIds = CreateKnowledgeSubmissionRequest.shape.citedSourceVersionIds;

/**
 * One row of `knowledge_submission_audiences_v1`, strictly. `allowed` and `refused_reason` must
 * agree (the SQL computes `allowed` as `refused_reason is null`): a row that says allowed with a
 * reason, or refused without one, is malformed rather than guessed at.
 */
const AudienceRow = z
  .strictObject({
    collection_id: UUID,
    collection_name: z.string().min(1),
    project_id: UUID.nullable(),
    allowed: z.boolean(),
    refused_reason: RefusedReason.nullable(),
  })
  .refine((r) => r.allowed === (r.refused_reason === null));

const AudienceRows = z.array(AudienceRow);

/** Fails closed: one malformed row fails the whole read, never a partial list. */
function parseAudienceRows(data: unknown): SubmissionAudiencesOutcome {
  const parsed = AudienceRows.safeParse(data);
  if (!parsed.success) {
    return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
  }
  const audiences: SubmissionAudience[] = [];
  for (const r of parsed.data) {
    const base = { collectionId: r.collection_id, collectionName: r.collection_name, projectId: r.project_id };
    // Only `allowed === true` allows. A refused row without a reason is schema drift: fail the whole
    // read rather than invent a reason (the refine above should already have rejected it).
    if (r.allowed === true && r.refused_reason === null) audiences.push({ ...base, allowed: true });
    else if (r.refused_reason !== null) audiences.push({ ...base, allowed: false, refusedReason: r.refused_reason });
    else return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
  }
  return { ok: true, audiences };
}

export interface SubmissionRpcClient {
  submit(input: SubmitKnowledgeInput): Promise<SubmissionIdOutcome>;
  /** FAQ-0018 form read: per collection, whether the server allows it as the audience. */
  audiences(input: SubmissionAudiencesInput): Promise<SubmissionAudiencesOutcome>;
  review(input: ReviewSubmissionInput): Promise<SubmissionIdOutcome>;
  withdraw(input: WithdrawSubmissionInput): Promise<SubmissionIdOutcome>;
}

export function createSubmissionRpcClient(deps: SubmissionRpcDeps): SubmissionRpcClient {
  const config = {
    postgrestBaseUrl: deps.postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };

  return {
    async submit(input) {
      const parsed = CreateKnowledgeSubmissionRequest.safeParse({
        collectionId: input.collectionId,
        kind: input.kind,
        proposedText: input.proposedText,
        contextDataClass: input.contextDataClass,
        citedSourceVersionIds: input.citedSourceVersionIds ?? [],
        ...(input.agentRunId ? { agentRunId: input.agentRunId } : {}),
        ...(input.reviewBy ? { reviewBy: input.reviewBy } : {}),
        ...(input.retryId == null ? {} : { retryId: input.retryId }),
      });
      if (!parsed.success) {
        return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "submit_employee_knowledge_v1",
        {
          p_collection_id: parsed.data.collectionId,
          p_kind: parsed.data.kind,
          p_proposed_text: parsed.data.proposedText,
          p_context_data_class: parsed.data.contextDataClass,
          p_cited_source_version_ids: parsed.data.citedSourceVersionIds,
          ...(parsed.data.agentRunId === undefined ? {} : { p_agent_run_id: parsed.data.agentRunId }),
          ...(parsed.data.reviewBy === undefined ? {} : { p_review_by: parsed.data.reviewBy }),
          ...(parsed.data.retryId === undefined ? {} : { p_retry_id: parsed.data.retryId }),
        },
        input.accessToken,
        config,
      );
      if (!outcome.ok) {
        if (outcome.kind === "backend_failure") {
          // 22023 alone also means a run or a citation was refused, so the DETAIL decides (ADR-0020).
          if (outcome.sqlstate === "22023" && outcome.detail === "retry_id_reused") {
            return { ok: false, kind: "retry_id_reused", message: SAFE_SUBMISSION_RPC_MESSAGE.retry_id_reused };
          }
          // tenant-rpc does not let the audience DETAILs through today, so this falls through to the
          // existing mapping (`rejected`) until it does: never a wrong audience reason.
          const audience = classifySubmitAudienceRefusal(outcome);
          if (audience !== undefined) return audience;
        }
        return mapTenantRpcFailure(outcome);
      }
      return parseUuidReturn(outcome.data);
    },

    async audiences(input) {
      const cited = CitedSourceVersionIds.safeParse(input.citedSourceVersionIds ?? []);
      const run = input.agentRunId == null ? undefined : UUID.safeParse(input.agentRunId);
      if (!cited.success || (run !== undefined && !run.success)) {
        return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "knowledge_submission_audiences_v1",
        {
          p_cited_source_version_ids: cited.data,
          ...(run === undefined ? {} : { p_agent_run_id: run.data }),
        },
        input.accessToken,
        config,
      );
      if (!outcome.ok) {
        // A 4xx with no SQLSTATE comes from PostgREST or the gateway (an expired token, a missing
        // function, a rate limit). It says nothing about the run or its sources, so it is a failure to
        // retry, not a refusal.
        if (outcome.kind === "backend_failure" && outcome.reason === "rejected" && outcome.sqlstate === undefined) {
          return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
        }
        return mapTenantRpcFailure(outcome);
      }
      return parseAudienceRows(outcome.data);
    },

    async review(input) {
      if (!UUID.safeParse(input.submissionId).success) {
        return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
      }
      const parsed = ReviewKnowledgeSubmissionRequest.safeParse({
        decision: input.decision,
        ...(input.reason ? { reason: input.reason } : {}),
      });
      if (!parsed.success) {
        return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "review_knowledge_submission_v1",
        {
          p_submission_id: input.submissionId,
          p_decision: parsed.data.decision,
          ...(parsed.data.reason === undefined ? {} : { p_reason: parsed.data.reason }),
        },
        input.accessToken,
        config,
      );
      if (!outcome.ok) {
        // 22023 alone also means "already decided" or another clash, so the DETAIL decides (#683).
        if (outcome.kind === "backend_failure" && outcome.sqlstate === "22023" && outcome.detail === "identical_note") {
          return { ok: false, kind: "identical_note", message: SAFE_SUBMISSION_RPC_MESSAGE.identical_note };
        }
        return mapTenantRpcFailure(outcome);
      }
      return parseUuidReturn(outcome.data);
    },

    async withdraw(input) {
      if (!UUID.safeParse(input.submissionId).success) {
        return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "withdraw_knowledge_submission_v1",
        { p_submission_id: input.submissionId },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure(outcome);
      return parseUuidReturn(outcome.data);
    },
  };
}
