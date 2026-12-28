import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { MarkingRunList } from "@/components/evals/marking-list";
import { MarkingNotice } from "@/components/evals/marking-parts";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { listEvalMarkingRuns } from "@/platform/evals/eval-marking";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps } from "../review-http";

export const dynamic = "force-dynamic";

/** T-303, #548: the finished pipeline runs whose answers this member may mark. The database decides which. */
export default async function MarkingRunsPage() {
  const env = chatEnv();
  const state = await readChatPageState(await headers(), env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return <MarkingNotice message={state.message} />;
  }
  if (state.accessToken === null) return <MarkingNotice message={SAFE_FAILURE_MESSAGE.backend_failure} />;

  const listed = await listEvalMarkingRuns(state.context, state.accessToken, evalRpcDeps(env));
  return listed.ok ? <MarkingRunList runs={listed.runs} /> : <MarkingNotice message={listed.employeeMessage} />;
}
