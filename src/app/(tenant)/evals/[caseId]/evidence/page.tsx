import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { CaseNotice } from "@/components/evals/case-list";
import { EvidencePicker } from "@/components/evals/evidence-picker";
import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { evalRpcDeps } from "../../review-http";
import { evidenceBlock, NOT_AVAILABLE_MESSAGE, UNRECOGNISED_ADVICE } from "../../review-view";

export const dynamic = "force-dynamic";

/**
 * T-303, ADR-0018 slice 4: find the passages that support a case. Nothing links here yet, because the choices
 * cannot be attached until the approval is wired to this page (slice 5).
 */
export default async function EvidencePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const env = chatEnv();
  const state = await readChatPageState(await headers(), env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return <CaseNotice message={state.message} />;
  }
  const { context, accessToken } = state;
  if (accessToken === null) return <CaseNotice message={SAFE_FAILURE_MESSAGE.backend_failure} />;

  const read = await getEvalCaseReview(context, accessToken, caseId, evalRpcDeps(env));
  if (!read.ok) {
    const advice = read.reason === "payload_unrecognised" ? ` ${UNRECOGNISED_ADVICE}` : "";
    return <CaseNotice message={`${read.employeeMessage}${advice}`} />;
  }
  if (read.case === null) return <CaseNotice message={NOT_AVAILABLE_MESSAGE} />;
  const blocked = evidenceBlock(read.case, context.userId);
  if (blocked !== null) return <CaseNotice message={blocked} />;

  const { id, question, payload } = read.case;
  // Keyed by case, so a choice made for one case is never shown for another.
  return (
    <EvidencePicker
      key={id}
      item={{
        id,
        question,
        answerPoints: payload.expectedAnswerPoints ?? [],
        expectedSource: (payload.expectedSource ?? "").trim() || "None given.",
      }}
    />
  );
}
