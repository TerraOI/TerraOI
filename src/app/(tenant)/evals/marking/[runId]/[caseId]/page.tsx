import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { MarkAnswer } from "@/components/evals/mark-answer";
import { MarkingNotice } from "@/components/evals/marking-parts";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";
import { listEvalMarkingCases, readEvalAnswer } from "@/platform/evals/eval-marking";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps, issueDecisionToken } from "../../../review-http";

export const dynamic = "force-dynamic";

/** T-303, #548: one answer of a run beside its question and expected points, and the lead's mark. */
export default async function MarkAnswerPage({ params }: { params: Promise<{ runId: string; caseId: string }> }) {
  const { runId, caseId } = await params;
  const env = chatEnv();
  const headerList = await headers();
  const state = await readChatPageState(headerList, env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return <MarkingNotice message={state.message} />;
  }
  const { context, accessToken } = state;
  const secret = env.IDENTITY_SESSION_KEY ?? null;
  if (accessToken === null || !hasUsableSecret(secret)) return <MarkingNotice message={SAFE_FAILURE_MESSAGE.backend_failure} />;

  const deps = evalRpcDeps(env);
  const [review, stored] = await Promise.all([
    getEvalCaseReview(context, accessToken, caseId, deps),
    readEvalAnswer(context, accessToken, { runId, caseId }, deps),
  ]);
  // Last on purpose. The list leaves out a case that was edited or approved again after the run (#674). So a
  // case it still has did not change before now, and the question read above is the one that was answered.
  const listed = await listEvalMarkingCases(context, accessToken, runId, deps);
  for (const read of [review, stored, listed]) {
    if (!read.ok) return <MarkingNotice message={read.employeeMessage} />;
  }
  if (!review.ok || !stored.ok || !listed.ok) return null;
  const item = listed.cases.find((entry) => entry.caseId === caseId.toLowerCase());
  if (item === undefined || review.case === null) return <MarkingNotice message="This case is not available in this run." />;

  const csrfToken = await issueDecisionToken(context.host, secret, headerList.get("cookie"));
  if (csrfToken === null) redirect(LOGIN_PATH);
  return (
    <MarkAnswer
      runId={runId}
      item={item}
      cases={listed.cases}
      question={review.case.question}
      expected={review.case.payload}
      answer={stored.answer}
      csrfToken={csrfToken}
    />
  );
}
