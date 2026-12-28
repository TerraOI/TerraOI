import { z } from "zod";

import { MAX_UNSUPPORTED_CLAIMS } from "@/components/evals/mark-limits";
import { recordEvalMark } from "@/platform/evals/record-eval-mark";
import { verifySessionCsrfToken } from "@/platform/identity/csrf";
import { readCappedBody } from "@/platform/identity/http-response";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import type { DecisionHttpDeps } from "./review-http";

/**
 * `POST /evals/mark` (T-303, #548), in the order of `POST /evals/decide`: exact Origin, JSON content type,
 * bounded body, strict body shape, verified session, CSRF token for this session, then `record_eval_mark_v1`.
 * The organisation comes from `TenantContext` and the lead from the member's own token: the body schema is
 * strict, so naming either is a 422. SQL alone decides whether this member may mark this answer (#1009).
 */

/** Three ids, two values and a token of at most 512 characters. */
const MAX_MARK_BODY_BYTES = 2048;

const MarkBody = z.strictObject({
  csrfToken: z.string().min(1).max(512),
  runId: z.uuid(),
  caseId: z.uuid(),
  correct: z.boolean().nullable(),
  unsupportedClaims: z.number().int().min(0).max(MAX_UNSUPPORTED_CLAIMS),
});

const INVALID_MESSAGE = "The mark is not valid. Nothing was saved.";
const UNAVAILABLE_MESSAGE =
  "The service is temporarily unavailable. Reload this page to see whether the mark was saved before you try again.";
/** SQL gives one answer for a missing permission and for an answer that is unknown or withheld. */
const REFUSED_MESSAGE = "The mark was refused and nothing was saved. You cannot mark this answer.";

function json(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
const fail = (status: number, error: string, message: string) => json(status, { ok: false, error, message });

function sameOrigin(request: Request): boolean {
  try {
    return request.headers.get("origin") === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function handleMarkPost(request: Request, deps: DecisionHttpDeps): Promise<Response> {
  if (!sameOrigin(request)) return fail(403, "origin_mismatch", "This request did not come from this workspace.");
  const media = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/json") return fail(415, "unsupported_media_type", "Send a JSON body.");

  let raw: string | null;
  try {
    raw = await readCappedBody(request, MAX_MARK_BODY_BYTES);
  } catch {
    // The body broke off, so this is a bad request. One that arrives whole but is not valid is a 422 (#470).
    return fail(400, "invalid", INVALID_MESSAGE);
  }
  if (raw === null) return fail(413, "too_large", "The request is too large.");
  let posted: unknown;
  try {
    posted = JSON.parse(raw);
  } catch {
    posted = null;
  }
  const body = MarkBody.safeParse(posted);
  if (!body.success) return fail(422, "invalid", INVALID_MESSAGE);
  const { csrfToken, ...mark } = body.data;

  const session = await deps.session(request);
  if (!session.ok) {
    const status = session.reason === "no_session" ? 401 : session.reason === "backend_failure" ? 503 : 403;
    return fail(status, session.reason, SAFE_FAILURE_MESSAGE[session.reason]);
  }
  const { context, accessToken } = session;
  const secret = deps.signingSecret;
  if (accessToken === null || !hasUsableSecret(secret)) return fail(503, "unavailable", UNAVAILABLE_MESSAGE);
  const cookieHeader = request.headers.get("cookie");
  const csrf = await verifySessionCsrfToken({ token: csrfToken, host: context.host, secret, now: deps.now(), cookieHeader });
  if (!csrf.ok) return fail(403, "csrf_invalid", "This page has expired. Reload the page or sign in again.");

  const outcome = await recordEvalMark(context, accessToken, mark, deps.rpc);
  if (outcome.ok) return json(200, { ok: true });
  if (outcome.reason === "run_not_markable") {
    return fail(409, outcome.reason, `${outcome.employeeMessage} Nothing was saved.`);
  }
  return outcome.reason === "tenancy"
    ? fail(403, "not_permitted", REFUSED_MESSAGE)
    : fail(503, "unavailable", UNAVAILABLE_MESSAGE);
}
