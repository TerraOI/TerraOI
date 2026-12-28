import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { CaseEdit } from "@/components/evals/case-edit";
import { CaseNotice } from "@/components/evals/case-list";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps, issueDecisionToken } from "../../review-http";
import { editBlock, NOT_AVAILABLE_MESSAGE, toCaseEditItem, UNRECOGNISED_ADVICE } from "../../review-view";

export const dynamic = "force-dynamic";

/** T-303 (#674): a reviewer corrects a case. Approving it stays a separate decision. */
export default async function EditPage({ params }: { params: Promise<{ caseId: string }> }) {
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
  const blocked = editBlock(read.case, context.userId);
  if (blocked !== null) return <CaseNotice message={blocked.message} />;

  const csrfToken = await issueDecisionToken(context.host, secret, headerList.get("cookie"));
  if (csrfToken === null) redirect(LOGIN_PATH);
  // Keyed by case and revision, so typed text never moves to another case or a newer version of this one.
  return <CaseEdit key={`${read.case.id}:${read.case.revision}`} csrfToken={csrfToken} item={toCaseEditItem(read.case)} />;
}
