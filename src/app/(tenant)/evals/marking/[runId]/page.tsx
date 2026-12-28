import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { MarkingCaseList } from "@/components/evals/marking-list";
import { MarkingNotice } from "@/components/evals/marking-parts";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { listEvalMarkingCases } from "@/platform/evals/eval-marking";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps } from "../../review-http";

export const dynamic = "force-dynamic";

/** T-303, #548: the cases of one run, and which answers still need a mark. An empty run never says why. */
export default async function MarkRunPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const env = chatEnv();
  const state = await readChatPageState(await headers(), env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return <MarkingNotice message={state.message} />;
  }
  if (state.accessToken === null) return <MarkingNotice message={SAFE_FAILURE_MESSAGE.backend_failure} />;

  const listed = await listEvalMarkingCases(state.context, state.accessToken, runId, evalRpcDeps(env));
  if (!listed.ok) return <MarkingNotice message={listed.employeeMessage} />;
  if (listed.cases.length === 0) return <MarkingNotice message="This run is not available." />;
  return <MarkingCaseList runId={runId} cases={listed.cases} />;
}
