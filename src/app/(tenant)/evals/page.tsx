import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import { CaseList, CaseNotice } from "@/components/evals/case-list";
import styles from "@/components/forms/forms.module.css";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { listEvalCasesForReview } from "@/platform/evals/eval-case-review";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps } from "./review-http";

export const dynamic = "force-dynamic";

/** T-303: the eval cases this member may review. The database decides which; nothing is added here. */
export default async function EvalCasesPage() {
  const env = chatEnv();
  const state = await readChatPageState(await headers(), env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return <CaseNotice message={state.message} />;
  }
  if (state.accessToken === null) return <CaseNotice message={SAFE_FAILURE_MESSAGE.backend_failure} />;

  const listed = await listEvalCasesForReview(state.context, state.accessToken, null, evalRpcDeps(env));
  if (!listed.ok) return <CaseNotice message={listed.employeeMessage} />;
  return (
    <>
      <Link className={styles.backLink} href="/evals/marking">
        Mark the answers of an eval run
      </Link>
      <CaseList cases={listed.cases} userId={state.context.userId} />
    </>
  );
}
