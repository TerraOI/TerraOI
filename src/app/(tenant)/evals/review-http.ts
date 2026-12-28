import { z } from "zod";

import { MAX_REASON_CHARS } from "@/components/evals/decision-limits";
import { MAX_QUOTE_CHARS, MAX_QUOTES } from "@/components/evals/evidence-limits";
import { buildSessionReader, chatPostgrestBase, type ChatEnv } from "@/platform/chat/adapters";
import type { TenantContext } from "@/contracts/tenant-context";
import type { ChatSessionRead } from "@/platform/chat/http";
import { approveEvalCaseAgain } from "@/platform/evals/approve-again";
import { approveEvalCaseWithEvidence, EvidenceQuotes, type EvidenceQuote } from "@/platform/evals/approve-with-evidence";
import { EvalCaseEdits } from "@/platform/evals/eval-case-edits";
import { getEvalCaseReview, type EvalCaseReview, type EvalCaseReviewDeps } from "@/platform/evals/eval-case-review";
import { DECISION_NOT_ACCEPTED_MESSAGE, reviewEvalCase, SOURCE_NOT_CURRENT_MESSAGE, STALE_CASE_MESSAGE } from "@/platform/evals/review-eval-case";
import { issueSessionCsrfToken, verifySessionCsrfToken } from "@/platform/identity/csrf";
import { readCappedBody } from "@/platform/identity/http-response";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import {
  approvalAgainBlock,
  approvalBlock,
  decisionBlock,
  editBlock,
  evidenceBlock,
  NOT_AVAILABLE_MESSAGE,
  UNRECOGNISED_ADVICE,
} from "./review-view";

/**
 * `POST /evals/decide` (T-303). Order: exact Origin, JSON content type, bounded body, strict body
 * shape, verified session, CSRF token for this session, then the case as this member may read it, then
 * `review_eval_case_v2`, or `approve_eval_case_with_evidence_v2` for an approval that names its evidence
 * (ADR-0018), or `approve_eval_case_again_v1` for one that names the current versions of a changed source. The
 * organisation comes from `TenantContext` and the reviewer from the
 * member's own token: the body schema is strict, so naming either is a 422.
 *
 * The body names the revision of the case that the page showed. SQL compares it under a lock, so of two
 * decisions on one revision the second is a conflict and records nothing (#674). The case is read first only
 * to say in words what is wrong.
 */

/**
 * JSON writes a UTF-16 unit in at most 6 bytes (`\u0001`). 200 more a quote hold its ids and keys, and 2,048
 * the token and the rest. A reason is far shorter than the quotes.
 */
export const MAX_DECISION_BODY_BYTES = MAX_QUOTES * (MAX_QUOTE_CHARS * 6 + 200) + 2048;

const target = { csrfToken: z.string().min(1).max(512), caseId: z.uuid(), revision: z.number().int().positive() };
/** The source text of a case has room for about this many ids. */
const MAX_SOURCE_VERSIONS = 50;
const DecisionBody = z.discriminatedUnion("decision", [
  z
    .strictObject({
      ...target,
      decision: z.literal("approve"),
      evidence: EvidenceQuotes.optional(),
      sourceVersionIds: z.array(z.uuid()).min(1).max(MAX_SOURCE_VERSIONS).optional(),
    })
    .refine((body) => body.evidence === undefined || body.sourceVersionIds === undefined),
  z.strictObject({
    ...target,
    decision: z.literal("reject"),
    reason: z.string().trim().min(1).max(MAX_REASON_CHARS),
  }),
  z.strictObject({ ...target, decision: z.literal("edit"), edits: EvalCaseEdits }),
]);

const UNAVAILABLE_MESSAGE =
  "The service is temporarily unavailable. If you typed anything, copy it first. Then reload this page to see whether the decision was saved before you try again.";

const EXPIRED_MESSAGE =
  "This page has expired. If you typed anything, copy it first. Then reload the page or sign in again.";
const EVIDENCE_UNAVAILABLE_MESSAGE =
  "The service is temporarily unavailable, so the approval could not be confirmed. Your quotes are still here. Open the case in another tab to see whether it was approved before you try again.";
const EVIDENCE_EXPIRED_MESSAGE =
  "This page has expired, and nothing was saved. Note the quotes you chose, then reload the page or sign in again and choose them again.";

const CHANGED_MESSAGE =
  "The case or its source changed after you opened it. Nothing was saved. Reload this page to see them as they are now.";

/** SQL answers a missing permission and a source withdrawn since the read with one code. */
const REFUSED_MESSAGE =
  "The decision was refused and nothing was saved. You may not have permission to decide this case, or its source may no longer be available to you.";

const BLOCK_STATUS = { own_draft: 403, already_decided: 409, source_not_current: 422 } as const;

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
  const body = DecisionBody.safeParse(posted);
  if (!body.success) return fail(422, "invalid", "The decision is not valid. Nothing was saved.");
  const { caseId, revision, decision, csrfToken } = body.data;
  const evidence = body.data.decision === "approve" ? body.data.evidence : undefined;
  const versions = body.data.decision === "approve" ? body.data.sourceVersionIds : undefined;
  const unavailable = () =>
    fail(503, "unavailable", evidence === undefined ? UNAVAILABLE_MESSAGE : EVIDENCE_UNAVAILABLE_MESSAGE);

  const session = await deps.session(request);
  if (!session.ok) {
    const status = session.reason === "no_session" ? 401 : session.reason === "backend_failure" ? 503 : 403;
    return fail(status, session.reason, SAFE_FAILURE_MESSAGE[session.reason]);
  }
  const { context, accessToken } = session;
  const secret = deps.signingSecret;
  if (accessToken === null || !hasUsableSecret(secret)) return unavailable();

  const cookieHeader = request.headers.get("cookie");
  const csrf = await verifySessionCsrfToken({ token: csrfToken, host: context.host, secret, now: deps.now(), cookieHeader });
  if (!csrf.ok) return fail(403, "csrf_invalid", evidence === undefined ? EXPIRED_MESSAGE : EVIDENCE_EXPIRED_MESSAGE);

  const read = await getEvalCaseReview(context, accessToken, caseId, deps.rpc);
  if (!read.ok) {
    if (read.reason === "payload_unrecognised") {
      return fail(422, read.reason, `${read.employeeMessage} ${UNRECOGNISED_ADVICE} Nothing was saved.`);
    }
    return read.reason === "tenancy"
      ? fail(403, "not_permitted", read.employeeMessage)
      : unavailable();
  }
  if (read.case === null) return fail(404, "not_available", `${NOT_AVAILABLE_MESSAGE} Nothing was saved.`);

  const blocked = (decision === "edit" ? editBlock : decisionBlock)(read.case, context.userId);
  if (blocked !== null) return fail(BLOCK_STATUS[blocked.code], blocked.code, blocked.message);
  if (read.case.revision !== revision) return stale(evidence !== undefined);
  const unapprovable =
    evidence !== undefined
      ? evidenceBlock(read.case, context.userId)
      : decision === "approve"
        ? (versions === undefined ? approvalBlock : approvalAgainBlock)(read.case)
        : null;
  if (unapprovable !== null) return fail(422, unapprovable.code, `${unapprovable.message} Nothing was saved.`);
  if (evidence !== undefined) return approveWithEvidence(context, accessToken, read.case, revision, evidence, deps.rpc);

  if (versions !== undefined) {
    const again = await approveEvalCaseAgain(context, accessToken, { caseId, revision, sourceVersionIds: versions }, deps.rpc);
    if (again.ok) return json(200, { ok: true });
    if (again.reason === "changed") return fail(409, "stale_case", CHANGED_MESSAGE);
    if (again.reason === "source_not_current") return fail(422, again.reason, `${SOURCE_NOT_CURRENT_MESSAGE} Nothing was saved.`);
    if (again.reason === "not_accepted") return fail(422, again.reason, `${DECISION_NOT_ACCEPTED_MESSAGE} Nothing was saved.`);
    return again.reason === "tenancy" ? fail(403, "not_permitted", REFUSED_MESSAGE) : unavailable();
  }

  const outcome = await reviewEvalCase(
    context,
    accessToken,
    { caseId, revision, decision, edits: editsArgument(body.data) },
    deps.rpc,
  );
  if (outcome.ok) return json(200, { ok: true });
  if (outcome.reason === "stale_case") return stale(false);
  if (outcome.reason === "source_not_current" || outcome.reason === "not_accepted") {
    return fail(422, outcome.reason, `${outcome.employeeMessage} Nothing was saved.`);
  }
  return outcome.reason === "tenancy"
    ? fail(403, "not_permitted", REFUSED_MESSAGE)
    : unavailable();
}

/** `p_edits` holds the reason of a rejection and the changed fields of an edit. */
function editsArgument(body: z.infer<typeof DecisionBody>): Record<string, unknown> {
  if (body.decision === "reject") return { reason: body.reason };
  return body.decision === "edit" ? body.edits : {};
}

function stale(withEvidence: boolean): Response {
  const next = withEvidence
    ? "Open the case in another tab to see what changed, then reload this page and choose the quotes again."
    : "If you typed anything, copy it first. Then reload this page to see the case as it is now.";
  return fail(409, "stale_case", `${STALE_CASE_MESSAGE} Nothing was saved. ${next}`);
}

async function approveWithEvidence(
  context: TenantContext,
  accessToken: string,
  evalCase: EvalCaseReview,
  revision: number,
  evidence: ReadonlyArray<EvidenceQuote>,
  rpc: EvalCaseReviewDeps,
): Promise<Response> {
  const outcome = await approveEvalCaseWithEvidence(context, accessToken, { evalCase, revision, evidence }, rpc);
  if (outcome.ok) return json(200, { ok: true });
  const { reason, employeeMessage } = outcome;
  if (reason === "stale_case") return stale(true);
  // The approval may have reached the database, so this is the one failure that cannot say "nothing was saved".
  if (reason === "backend_failure") return fail(503, "unavailable", EVIDENCE_UNAVAILABLE_MESSAGE);
  const place = "quoteIndex" in outcome && outcome.quoteIndex !== null ? `Quote ${outcome.quoteIndex + 1}: ` : "";
  const refused = reason === "tenancy" || reason === "not_permitted";
  return fail(refused ? 403 : 422, refused ? "not_permitted" : reason, `${place}${employeeMessage} Nothing was saved.`);
}
