import { z } from "zod";

import { MAX_REASON_CHARS } from "@/components/evals/decision-limits";
import { buildSessionReader, chatPostgrestBase, type ChatEnv } from "@/platform/chat/adapters";
import type { ChatSessionRead } from "@/platform/chat/http";
import { getEvalCaseReview, type EvalCaseReviewDeps } from "@/platform/evals/eval-case-review";
import { reviewEvalCase } from "@/platform/evals/review-eval-case";
import { issueSessionCsrfToken, verifySessionCsrfToken } from "@/platform/identity/csrf";
import { readCappedBody } from "@/platform/identity/http-response";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { approvalBlock, decisionBlock, NOT_AVAILABLE_MESSAGE, UNRECOGNISED_ADVICE } from "./review-view";

/**
 * `POST /evals/decide` (T-303). Order: exact Origin, JSON content type, bounded body, strict body
 * shape, verified session, CSRF token for this session, then the case as this member may read it, then
 * `review_eval_case_v1`. The organisation comes from `TenantContext` and the reviewer from the
 * member's own token: the body schema is strict, so naming either is a 422.
 *
 * The case is read first because the RPC does not refuse a second decision (#674). That check is not
 * atomic: two decisions sent at the same moment can both reach the RPC. Closing it needs SQL.
 */

/** 4 UTF-8 bytes a character, doubled for JSON escapes, plus room for the token and keys. */
export const MAX_DECISION_BODY_BYTES = MAX_REASON_CHARS * 4 * 2 + 2048;

const target = { csrfToken: z.string().min(1).max(512), caseId: z.uuid() };
const DecisionBody = z.discriminatedUnion("decision", [
  z.strictObject({ ...target, decision: z.literal("approve") }),
  z.strictObject({
    ...target,
    decision: z.literal("reject"),
    reason: z.string().trim().min(1).max(MAX_REASON_CHARS),
  }),
]);
const EditBody = z.looseObject({ decision: z.literal("edit") });

const UNAVAILABLE_MESSAGE =
  "The service is temporarily unavailable. If you typed a reason, copy it first. Then reload this page to see whether the decision was saved before you try again.";

/** SQL answers a missing permission and a source withdrawn since the read with one code. */
const REFUSED_MESSAGE =
  "The decision was refused and nothing was saved. You may not have permission to decide this case, or its source may no longer be available to you.";

export interface DecisionHttpDeps {
  session(request: Request): Promise<ChatSessionRead>;
  signingSecret: string | null;
  now(): number;
  rpc: EvalCaseReviewDeps;
}

export function evalRpcDeps(env: Partial<ChatEnv>): EvalCaseReviewDeps {
  return { postgrestBaseUrl: chatPostgrestBase(env), publishableKey: env.SUPABASE_ANON_KEY };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The token the case page puts in its form and `handleDecisionPost` checks. Null without a session. */
export function issueDecisionToken(host: string, secret: string, cookieHeader: string | null): Promise<string | null> {
  return issueSessionCsrfToken({ host, secret, now: nowSeconds(), cookieHeader });
}

export function decisionHttpDeps(env: Partial<ChatEnv>): DecisionHttpDeps {
  return {
    session: buildSessionReader(env),
    signingSecret: env.IDENTITY_SESSION_KEY ?? null,
    now: nowSeconds,
    rpc: evalRpcDeps(env),
  };
}

export function json(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function fail(status: number, error: string, message: string): Response {
  return json(status, { ok: false, error, message });
}

export function sameOrigin(request: Request): boolean {
  try {
    return request.headers.get("origin") === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function handleDecisionPost(request: Request, deps: DecisionHttpDeps): Promise<Response> {
  if (!sameOrigin(request)) {
    return fail(403, "origin_mismatch", "This request did not come from this workspace.");
  }
  const media = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/json") return fail(415, "unsupported_media_type", "Send a JSON body.");

  let raw: string | null;
  try {
    raw = await readCappedBody(request, MAX_DECISION_BODY_BYTES);
  } catch {
    // The body broke off, so this is a bad request. One that arrives whole but is not valid is a 422 (#470).
    return fail(400, "invalid", "The decision is not valid. Nothing was saved.");
  }
  if (raw === null) return fail(413, "too_large", "The request is too large.");
  let posted: unknown;
  try {
    posted = JSON.parse(raw);
  } catch {
    posted = null;
  }
  if (EditBody.safeParse(posted).success) {
    return fail(422, "edit_unavailable", "Editing is not available yet. Nothing was changed.");
  }
  const body = DecisionBody.safeParse(posted);
  if (!body.success) return fail(422, "invalid", "The decision is not valid. Nothing was saved.");
  const { caseId, decision, csrfToken } = body.data;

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
  if (!csrf.ok) return fail(403, "csrf_invalid", "This page has expired. If you typed a reason, copy it first. Then reload the page or sign in again.");

  const read = await getEvalCaseReview(context, accessToken, caseId, deps.rpc);
  if (!read.ok) {
    if (read.reason === "payload_unrecognised") {
      return fail(422, read.reason, `${read.employeeMessage} ${UNRECOGNISED_ADVICE} Nothing was saved.`);
    }
    return read.reason === "tenancy"
      ? fail(403, "not_permitted", read.employeeMessage)
      : fail(503, "unavailable", UNAVAILABLE_MESSAGE);
  }
  if (read.case === null) return fail(404, "not_available", `${NOT_AVAILABLE_MESSAGE} Nothing was saved.`);

  const blocked = decisionBlock(read.case, context.userId);
  if (blocked !== null) return fail(blocked.code === "own_draft" ? 403 : 409, blocked.code, blocked.message);
  const unapprovable = decision === "approve" ? approvalBlock(read.case) : null;
  if (unapprovable !== null) return fail(422, unapprovable.code, `${unapprovable.message} Nothing was saved.`);

  const outcome = await reviewEvalCase(
    context,
    accessToken,
    { caseId, decision, ...(body.data.decision === "reject" ? { edits: { reason: body.data.reason } } : {}) },
    deps.rpc,
  );
  if (outcome.ok) return json(200, { ok: true });
  if (outcome.reason === "source_not_current") {
    return fail(422, outcome.reason, `${outcome.employeeMessage} Nothing was saved.`);
  }
  return outcome.reason === "tenancy"
    ? fail(403, "not_permitted", REFUSED_MESSAGE)
    : fail(503, "unavailable", UNAVAILABLE_MESSAGE);
}
