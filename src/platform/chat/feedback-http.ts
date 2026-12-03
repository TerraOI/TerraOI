import type { TenantContext } from "@/contracts/tenant-context";
import { SAFE_FAILURE_MESSAGE, type TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";

import { FEEDBACK_MESSAGE, FeedbackRequest, MAX_CORRECTION_CHARS, rateAnswer, type FeedbackDeps } from "./feedback";

/**
 * `POST /chat/feedback`: the handler behind the answer rating controls (T-302 PR-2), kept free of
 * framework imports like `http.ts` so it is unit testable; the route file only wires it.
 *
 * Order: exact Origin, JSON content type, bounded body, strict body shape (422 before any tenant
 * lookup), then the verified session, then `rateAnswer`. The tenant is never read from the body: the
 * body schema is strict, so an `organisationId` there is a 422, and the run's ownership is decided by
 * the database (`rate_answer_v1`), whose refusal arrives here as 403. Bodies carry a closed key and
 * one safe sentence: no SQLSTATE, tenant id, table or stack (plan §8.2).
 */

/**
 * Derived from the correction limit so every valid correction fits (PR #309 Round 1 B1): at most
 * 4 UTF-8 bytes per character, doubled as headroom for JSON escaping (a control character escapes
 * to six bytes, `\uXXXX`, which is still under 4 × 2), plus 1 KiB for the run id, kind and keys.
 * 4000 CJK characters are about 12 KB on the wire, which the old 8 KiB cap refused.
 */
export const MAX_FEEDBACK_BODY_BYTES = MAX_CORRECTION_CHARS * 4 * 2 + 1024;

function declaredLength(request: Request): number | null {
  const raw = request.headers.get("content-length");
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export type FeedbackSessionRead =
  | { ok: true; context: TenantContext; accessToken: string | null }
  | { ok: false; reason: TenantFailureReason };

export interface FeedbackHttpDeps {
  session(request: Request): Promise<FeedbackSessionRead>;
  rpc: FeedbackDeps;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function fail(status: number, error: string, message: string): Response {
  return json(status, { ok: false, error, message });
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

function sessionFailure(reason: TenantFailureReason): Response {
  const status = reason === "no_session" ? 401 : reason === "backend_failure" ? 503 : 403;
  return fail(status, reason, SAFE_FAILURE_MESSAGE[reason]);
}

export async function handleFeedbackPost(request: Request, deps: FeedbackHttpDeps): Promise<Response> {
  if (originMismatch(request)) {
    return fail(403, "origin_mismatch", "This request did not come from this workspace.");
  }
  const media = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/json") return fail(415, "unsupported_media_type", "Send a JSON body.");

  // A declared oversize is refused before the body is read, as in `http.ts`.
  const declared = declaredLength(request);
  if (declared !== null && declared > MAX_FEEDBACK_BODY_BYTES) {
    return fail(413, "invalid", FEEDBACK_MESSAGE.invalid);
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return fail(422, "invalid", FEEDBACK_MESSAGE.invalid);
  }
  if (new TextEncoder().encode(raw).length > MAX_FEEDBACK_BODY_BYTES) {
    return fail(413, "invalid", FEEDBACK_MESSAGE.invalid);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return fail(422, "invalid", FEEDBACK_MESSAGE.invalid);
  }
  // A malformed body costs no tenant lookup and no RPC; the rejected key names are not echoed.
  if (!FeedbackRequest.safeParse(body).success) return fail(422, "invalid", FEEDBACK_MESSAGE.invalid);

  const session = await deps.session(request);
  if (!session.ok) return sessionFailure(session.reason);

  const outcome = await rateAnswer(session.context, session.accessToken, body, deps.rpc);
  if (outcome.ok) return json(200, { ok: true, message: FEEDBACK_MESSAGE.saved });
  const status = outcome.reason === "refused" ? 403 : outcome.reason === "invalid" ? 422 : 503;
  return fail(status, outcome.reason, outcome.employeeMessage);
}
