import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { CaseDecision } from "@/components/evals/case-decision";
import { CaseNotice } from "@/components/evals/case-list";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { listCurrentCaseSources } from "@/platform/evals/approve-again";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps, issueDecisionToken } from "../review-http";
import { approvesAgain, NOT_AVAILABLE_MESSAGE, toCaseReviewCase, UNRECOGNISED_ADVICE } from "../review-view";

export const dynamic = "force-dynamic";

/** T-303: one eval case with its decision controls. A case that cannot be read never says why. */
export default async function EvalCasePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const env = chatEnv();
  const headerList = await headers();
  const state = await readChatPageState(headerList, env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return <CaseNotice message={state.message} />;
  }
  const { context, accessToken } = state;
  const secret = env.IDENTITY_SESSION_KEY ?? null;
  if (accessToken === null || !hasUsableSecret(secret)) {
    return <CaseNotice message={SAFE_FAILURE_MESSAGE.backend_failure} />;
  }

  const read = await getEvalCaseReview(context, accessToken, caseId, evalRpcDeps(env));
  if (!read.ok) {
    const advice = read.reason === "payload_unrecognised" ? ` ${UNRECOGNISED_ADVICE}` : "";
    return <CaseNotice message={`${read.employeeMessage}${advice}`} />;
  }
  if (read.case === null) return <CaseNotice message={NOT_AVAILABLE_MESSAGE} />;

  const current = approvesAgain(read.case)
    ? await listCurrentCaseSources(context, accessToken, read.case.id, evalRpcDeps(env))
    : null;
  if (current?.ok === false) return <CaseNotice message={current.employeeMessage} />;

  const csrfToken = await issueDecisionToken(context.host, secret, headerList.get("cookie"));
  if (csrfToken === null) redirect(LOGIN_PATH);
  // Keyed by case, so moving between cases never carries a typed reason or an outcome across.
  const item = toCaseReviewCase(read.case, context.userId, current?.sources);
  return <CaseDecision key={read.case.id} item={item} csrfToken={csrfToken} />;
}
