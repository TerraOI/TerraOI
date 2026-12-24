import { readCappedBody } from "@/platform/identity/http-response";
import type { TenantContext } from "@/contracts/tenant-context";
import type { TenantFailureReason, TenantResolution } from "@/platform/tenancy/resolve-tenant-context";

import { ReviewTextRequest, type ReviewTextOutcome } from "./review-text";
import { SAFE_REVIEW_MESSAGES } from "./review-handlers";

/**
 * `POST /api/knowledge/review/text` (#848, ADR-0022). Tenant comes only from the resolved context.
 * The body names the document and the reading page, and nothing else.
 */

const MAX_REQUEST_BODY_BYTES = 1_024;

export interface ReviewTextDeps {
  resolveContext(request: Request): Promise<TenantResolution>;
  accessToken(request: Request): Promise<string | null>;
  read(caller: { context: TenantContext; accessToken: string }, request: ReviewTextRequest): Promise<ReviewTextOutcome>;
}

const CONTEXT_STATUS: Record<TenantFailureReason, number> = {
  missing_host: 404,
  malformed_host: 404,
  too_many_labels: 404,
  preview_alias: 404,
  ip_literal: 404,
  unknown_host: 404,
  reserved_host: 404,
  tenant_not_live: 403,
  no_session: 401,
  not_a_member: 403,
  membership_not_active: 403,
  backend_failure: 503,
};

function reply(status: number, code: string, body?: unknown): Response {
  return new Response(
    JSON.stringify(
      body ?? {
        error: {
          code,
          message: SAFE_REVIEW_MESSAGES[code] ?? SAFE_REVIEW_MESSAGES.internal_error,
        },
      },
    ),
    { status, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
}

function contextCode(reason: TenantFailureReason): string {
  switch (reason) {
    case "no_session":
      return "unauthorized";
    case "backend_failure":
      return "internal_error";
    case "not_a_member":
    case "membership_not_active":
    case "tenant_not_live":
      return "forbidden";
    case "missing_host":
    case "malformed_host":
    case "too_many_labels":
    case "preview_alias":
    case "ip_literal":
    case "unknown_host":
    case "reserved_host":
      return "not_found";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

function originMismatch(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return origin !== new URL(request.url).origin;
  } catch {
    return true;
  }
}

export async function handleReviewText(request: Request, deps: ReviewTextDeps): Promise<Response> {
  const resolution = await deps.resolveContext(request);
  if (!resolution.ok) return reply(CONTEXT_STATUS[resolution.reason], contextCode(resolution.reason));
  if (originMismatch(request)) return reply(403, "origin_mismatch");
  const token = await deps.accessToken(request);
  if (token === null || token.trim().length === 0) return reply(401, "unauthorized");

  const contentType = request.headers.get("content-type");
  if (contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return reply(415, "unsupported_media_type");
  }
  let text: string | null;
  try {
    text = await readCappedBody(request, MAX_REQUEST_BODY_BYTES);
  } catch {
    return reply(400, "invalid_request");
  }
  if (text === null) return reply(413, "payload_too_large");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return reply(400, "invalid_request");
  }
  const parsed = ReviewTextRequest.safeParse(value);
  if (!parsed.success) return reply(400, "invalid_request");

  const outcome = await deps.read({ context: resolution.context, accessToken: token }, parsed.data);
  if (outcome.ok) return reply(200, "ok", outcome.text);
  switch (outcome.reason) {
    case "invalid":
      return reply(400, "invalid_request");
    case "not_found":
      return reply(404, "not_found");
    case "not_permitted":
      return reply(403, "forbidden");
    case "unavailable":
      return reply(503, "internal_error");
    default: {
      const unreachable: never = outcome.reason;
      return reply(500, unreachable);
    }
  }
}
