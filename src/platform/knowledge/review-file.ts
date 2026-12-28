import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { SAFE_FAILURE_MESSAGE, type TenantFailureReason, type TenantResolution } from "@/platform/tenancy/resolve-tenant-context";
import { withTenantRpc, type TenantRpcConfig, type TenantRpcOutcome } from "@/platform/tenancy/tenant-rpc";

import { StoredFileRows, openStoredFile, type StoredFileDeps, type StoredFileFailureReason, type StoredFileResult } from "./stored-file";

/**
 * `GET /api/knowledge/review/file/[id]` (#848, ADR-0028): a reviewer opens the uploaded file of a document
 * that waits for their review. `open_review_file_v1` decides on every click and records the open; Storage
 * then applies the same rule to the reviewer's own token.
 *
 * The person sees a refusal in a browser tab, so it is one plain sentence. Everybody who may not open the
 * file gets the same one, whatever the reason.
 */

type ReviewFileFailure =
  | Exclude<Extract<TenantRpcOutcome, { ok: false }>["kind"], "tenancy">
  | "invalid_response"
  | StoredFileFailureReason;

export type ReviewFileResult =
  | Extract<StoredFileResult, { kind: "stream" }>
  | { kind: "not_available" }
  | { kind: "failed"; reason: ReviewFileFailure };

export async function openReviewFile(
  caller: { context: TenantContext; accessToken: string },
  sourceVersionId: string,
  config: TenantRpcConfig,
  deps: StoredFileDeps = {},
): Promise<ReviewFileResult> {
  // The RPC takes a uuid. Anything else names no document, and must not read differently from one.
  if (!z.uuid().safeParse(sourceVersionId).success) return { kind: "not_available" };
  const args = { p_source_version_id: sourceVersionId };
  const granted = await withTenantRpc(caller.context, "open_review_file_v1", args, caller.accessToken, config);
  if (!granted.ok) return granted.kind === "tenancy" ? { kind: "not_available" } : { kind: "failed", reason: granted.kind };
  if (config.postgrestBaseUrl === undefined) return { kind: "failed", reason: "not_configured" };
  const rows = StoredFileRows.safeParse(granted.data);
  if (!rows.success) return { kind: "failed", reason: "invalid_response" };
  const row = rows.data[0];
  if (row === undefined || row.o_media_type === null) return { kind: "not_available" };
  const file = { postgrestBaseUrl: config.postgrestBaseUrl, objectRef: row.o_object_ref, mediaType: row.o_media_type };
  return openStoredFile(file, caller.accessToken, deps);
}

export const REVIEW_FILE_NOT_AVAILABLE =
  "This file is not available. The document may already have been decided or removed, or you may not have permission to review it.";

export interface ReviewFileDeps {
  resolveContext(request: Request): Promise<TenantResolution>;
  accessToken(request: Request): Promise<string | null>;
  open(caller: { context: TenantContext; accessToken: string }, sourceVersionId: string, signal: AbortSignal): Promise<ReviewFileResult>;
}

/** Refused opens are counted in the log by reason, with no id of any kind (#556). */
function refused(status: number, reason: TenantFailureReason | ReviewFileFailure | "not_available", text: string): Response {
  console.info("review file open refused", { reason });
  return new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

/** `deps` is null while a binding is missing. */
export async function handleReviewFileGet(request: Request, id: string, deps: ReviewFileDeps | null): Promise<Response> {
  if (deps === null) return refused(503, "not_configured", SAFE_FAILURE_MESSAGE.backend_failure);
  const resolution = await deps.resolveContext(request);
  if (!resolution.ok) {
    const { reason } = resolution;
    if (reason === "no_session") return refused(401, reason, SAFE_FAILURE_MESSAGE.no_session);
    if (reason === "backend_failure") return refused(503, reason, SAFE_FAILURE_MESSAGE.backend_failure);
    return refused(404, reason, REVIEW_FILE_NOT_AVAILABLE);
  }
  const accessToken = await deps.accessToken(request);
  if (accessToken === null || accessToken.trim() === "") return refused(401, "no_session", SAFE_FAILURE_MESSAGE.no_session);

  const opened = await deps.open({ context: resolution.context, accessToken }, id, request.signal);
  switch (opened.kind) {
    case "stream":
      return new Response(opened.body, { status: 200, headers: opened.headers });
    case "not_available":
      return refused(404, "not_available", REVIEW_FILE_NOT_AVAILABLE);
    case "failed":
      return refused(503, opened.reason, SAFE_FAILURE_MESSAGE.backend_failure);
  }
}
