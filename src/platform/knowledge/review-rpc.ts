import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { SourceAuthority } from "@/platform/retrieval/source-authority";
import {
  withTenantRpc,
  type BackendFailureReason,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

/**
 * Typed client for T-213 review/publish/revoke/reclass RPCs (F13/F14/#21, FAQ-0011, plan §7.2 steps 7–9).
 *
 * Every call goes through `withTenantRpc`: `p_organisation_id` comes only from `TenantContext`.
 * PostgREST bodies never reach employee copy.
 */

const UUID = z.uuid();
const DECISION = z.enum(["approve", "reject"]);
/** `review_decisions.reason` and `source_versions.failure_note` both check 1..500 characters. */
export const MAX_REVIEW_REASON_CHARS = 500;
const REASON = z.string().trim().min(1).max(MAX_REVIEW_REASON_CHARS);
/** M1-ingestible raise targets only; `restricted` is refused at the client (mirrors SQL #21). */
const RECLASS_DATA_CLASS = z.enum(["public", "internal", "client_confidential"]);

/** Mirrors `review_reclass_v1` SQL refusal for restricted (#21 / 23514). */
export const RESTRICTED_RECLASS_MESSAGE =
  "raising to restricted is refused in M1; revoke the sources instead";

export interface ReviewRpcDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` by `withTenantRpc` (#366 ruling, FAQ-0027).
   * Never a secret or privileged key.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

export type ReviewRpcFailureKind =
  | "validation"
  | "tenancy"
  | "constraint"
  | "rejected"
  | "newer_version"
  | "backend_failure"
  | "not_configured";

export interface ReviewRpcFailure {
  ok: false;
  kind: ReviewRpcFailureKind;
  message: string;
}

export type ReviewVoidOutcome = { ok: true } | ReviewRpcFailure;
export type SetAuthorityOutcome = { ok: true; changed: boolean } | ReviewRpcFailure;
export type ReviewIdOutcome = { ok: true; id: string } | ReviewRpcFailure;

/** Fixed employee-safe messages: no SQLSTATE, table, host or tenant name. */
export const SAFE_REVIEW_RPC_MESSAGE: Record<ReviewRpcFailureKind, string> = {
  validation: "Check the fields and try again.",
  tenancy:
    "You do not have permission to perform this action in this workspace.",
  constraint:
    "That change could not be applied. The target may not exist in this workspace.",
  rejected: "The change could not be applied. It may already have been made.",
  newer_version: "A newer version is already published.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
  not_configured: "The service is temporarily unavailable. Please try again.",
};

/** Said only when the database refused the retry of a revoke, so the revoke was rolled back (#688). */
export const SOURCE_NOT_REVOKED_MESSAGE = "The source was not revoked. Please try again.";

function mapBackendFailure(reason: BackendFailureReason): ReviewRpcFailure {
  switch (reason) {
    case "rejected":
      return {
        ok: false,
        kind: "rejected",
        message: SAFE_REVIEW_RPC_MESSAGE.rejected,
      };
    case "transport":
    case "timeout":
    case "server_error":
    case "invalid_response":
      return {
        ok: false,
        kind: "backend_failure",
        message: SAFE_REVIEW_RPC_MESSAGE.backend_failure,
      };
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return {
        ok: false,
        kind: "backend_failure",
        message: SAFE_REVIEW_RPC_MESSAGE.backend_failure,
      };
    }
  }
}

function mapTenantRpcFailure(failure: TenantRpcFailure): ReviewRpcFailure {
  switch (failure.kind) {
    case "tenancy":
      return {
        ok: false,
        kind: "tenancy",
        message: SAFE_REVIEW_RPC_MESSAGE.tenancy,
      };
    case "not_configured":
      return {
        ok: false,
        kind: "not_configured",
        message: SAFE_REVIEW_RPC_MESSAGE.not_configured,
      };
    case "backend_failure":
      // "No such row in this organisation": the same answer for an unknown id and another
      // organisation's id, because the RPC raises the same code for both.
      if (failure.sqlstate === "P0002") {
        return {
          ok: false,
          kind: "constraint",
          message: SAFE_REVIEW_RPC_MESSAGE.constraint,
        };
      }
      // Approve and publish raise 22023 for several refusals and name this one in DETAIL (#631).
      if (failure.sqlstate === "22023" && failure.detail === "newer_version") {
        return {
          ok: false,
          kind: "newer_version",
          message: SAFE_REVIEW_RPC_MESSAGE.newer_version,
        };
      }
      return mapBackendFailure(failure.reason);
    default: {
      const _exhaustive: never = failure;
      void _exhaustive;
      return {
        ok: false,
        kind: "backend_failure",
        message: SAFE_REVIEW_RPC_MESSAGE.backend_failure,
      };
    }
  }
}

function parseUuidReturn(data: unknown): ReviewIdOutcome {
  const parsed = UUID.safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      kind: "backend_failure",
      message: SAFE_REVIEW_RPC_MESSAGE.backend_failure,
    };
  }
  return { ok: true, id: parsed.data };
}

export interface ReviewDecisionInput {
  context: TenantContext;
  accessToken: string;
  sourceVersionId: string;
  decision: "approve" | "reject";
  reason?: string | null;
}

export interface PublishVersionInput {
  context: TenantContext;
  accessToken: string;
  sourceVersionId: string;
}

export interface RevokeSourceInput {
  context: TenantContext;
  accessToken: string;
  sourceId: string;
  reason?: string | null;
}

export interface ReclassCollectionInput {
  context: TenantContext;
  accessToken: string;
  collectionId: string;
  /** Runtime-validated; `restricted` is refused client-side with the SQL message. */
  newDataClass: string;
}

export interface SetSourceAuthorityInput {
  context: TenantContext;
  accessToken: string;
  sourceVersionId: string;
  authority: SourceAuthority;
}

export interface ReviewRpcClient {
  reviewDecision(input: ReviewDecisionInput): Promise<ReviewIdOutcome>;
  publishKnowledgeVersion(input: PublishVersionInput): Promise<ReviewIdOutcome>;
  revokeSource(input: RevokeSourceInput): Promise<ReviewVoidOutcome>;
  reclassCollection(input: ReclassCollectionInput): Promise<ReviewIdOutcome>;
  /** `changed` is false when the version already had this value (#708). */
  setSourceAuthority(input: SetSourceAuthorityInput): Promise<SetAuthorityOutcome>;
}

export function createReviewRpcClient(deps: ReviewRpcDeps): ReviewRpcClient {
  const config = {
    postgrestBaseUrl: deps.postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };

  return {
    async reviewDecision(input) {
      if (
        !UUID.safeParse(input.sourceVersionId).success ||
        !DECISION.safeParse(input.decision).success
      ) {
        return {
          ok: false,
          kind: "validation",
          message: SAFE_REVIEW_RPC_MESSAGE.validation,
        };
      }
      const reason =
        input.reason === undefined ||
        input.reason === null ||
        input.reason === ""
          ? undefined
          : REASON.safeParse(input.reason);
      if (reason !== undefined && !reason.success) {
        return {
          ok: false,
          kind: "validation",
          message: SAFE_REVIEW_RPC_MESSAGE.validation,
        };
      }
      const outcome = await withTenantRpc(
        input.context,
        "review_decision_v1",
        {
          p_source_version_id: input.sourceVersionId,
          p_decision: input.decision,
          ...(reason === undefined ? {} : { p_reason: reason.data }),
        },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure(outcome);
      return parseUuidReturn(outcome.data);
    },

    async publishKnowledgeVersion(input) {
      if (!UUID.safeParse(input.sourceVersionId).success) {
        return {
          ok: false,
          kind: "validation",
          message: SAFE_REVIEW_RPC_MESSAGE.validation,
        };
      }
      const outcome = await withTenantRpc(
        input.context,
        "publish_knowledge_version_v1",
        { p_source_version_id: input.sourceVersionId },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure(outcome);
      return parseUuidReturn(outcome.data);
    },

    async revokeSource(input) {
      if (!UUID.safeParse(input.sourceId).success) {
        return {
          ok: false,
          kind: "validation",
          message: SAFE_REVIEW_RPC_MESSAGE.validation,
        };
      }
      const reason =
        input.reason === undefined ||
        input.reason === null ||
        input.reason === ""
          ? undefined
          : REASON.safeParse(input.reason);
      if (reason !== undefined && !reason.success) {
        return {
          ok: false,
          kind: "validation",
          message: SAFE_REVIEW_RPC_MESSAGE.validation,
        };
      }
      const revoke = () =>
        withTenantRpc(
          input.context,
          "revoke_source_v1",
          {
            p_source_id: input.sourceId,
            ...(reason === undefined ? {} : { p_reason: reason.data }),
          },
          input.accessToken,
          config,
        );
      const first = await revoke();
      if (first.ok) return { ok: true };
      // Postgres rolled the revoke back to end a deadlock. A revoke is idempotent, so run it once more (#688).
      if (first.kind !== "backend_failure" || first.sqlstate !== "40P01") return mapTenantRpcFailure(first);
      const retry = await revoke();
      if (retry.ok) return { ok: true };
      // A SQLSTATE proves the rollback. Without one, the retry may have been committed.
      if (retry.kind === "backend_failure" && retry.sqlstate !== undefined) {
        return { ...mapTenantRpcFailure(retry), message: SOURCE_NOT_REVOKED_MESSAGE };
      }
      return mapTenantRpcFailure(retry);
    },

    async reclassCollection(input) {
      if (!UUID.safeParse(input.collectionId).success) {
        return { ok: false, kind: "validation", message: SAFE_REVIEW_RPC_MESSAGE.validation };
      }
      // Refuse restricted before the enum parse so the message mirrors SQL (#21).
      if (input.newDataClass === "restricted") {
        return { ok: false, kind: "validation", message: RESTRICTED_RECLASS_MESSAGE };
      }
      const dataClass = RECLASS_DATA_CLASS.safeParse(input.newDataClass);
      if (!dataClass.success) {
        return { ok: false, kind: "validation", message: SAFE_REVIEW_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "review_reclass_v1",
        {
          p_collection_id: input.collectionId,
          p_new_data_class: dataClass.data,
        },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure(outcome);
      return parseUuidReturn(outcome.data);
    },

    async setSourceAuthority(input) {
      if (!UUID.safeParse(input.sourceVersionId).success || !SourceAuthority.safeParse(input.authority).success) {
        return { ok: false, kind: "validation", message: SAFE_REVIEW_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "set_source_authority_v1",
        { p_source_version_id: input.sourceVersionId, p_authority: input.authority },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure(outcome);
      if (typeof outcome.data !== "boolean") return mapBackendFailure("invalid_response");
      return { ok: true, changed: outcome.data };
    },
  };
}
