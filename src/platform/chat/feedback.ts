import { z } from "zod";

import { maxDataClass, type DataClass } from "@/contracts/data-class";
import type { TenantContext } from "@/contracts/tenant-context";
import { draftEvalCaseFromFeedback } from "@/platform/evals/draft-from-feedback";
import { withTenantRpc, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { createChatStore, type ChatStore } from "./store";

/**
 * T-302 answer feedback client: Useful / Incorrect / Suggest correction on a delivered answer
 * (plan §7.4). No route and no UI here; this is the call both will make.
 *
 * - The rating is one row per user per run, written by `rate_answer_v1` as the signed-in user through
 *   `withTenantRpc`: the tenant comes from `TenantContext` only, and the database refuses a run that is
 *   not the caller's own, another tenant's, a forged id or a suspended member (pgTAP 085).
 * - An Incorrect or Suggest-correction rating then drafts a `pilot` eval case through T-312's
 *   `draft_eval_case_from_feedback_v1` (#102). The expert and data class are read back from the
 *   caller's own stored run and conversation, never from the input, and the class is the highest of
 *   the question's and the run's (§6.2). The case question is the database's: it reads the run's own
 *   question through `agent_runs.user_message_id` and ignores the text sent here (#642). A draft that cannot be made never undoes the rating.
 *   Every draft is filed as `answerable`, whatever the run status; the lead can change it in review
 *   (#446, FAQ-0030).
 * - Correction text is data: stored and shown to reviewers, never interpreted (AGENTS.md §4.8).
 */

/** The longest correction, in characters; the UI and `rate_answer_v1` enforce the same limit. */
export const MAX_CORRECTION_CHARS = 4000;

/** `strictObject`: a question, expert, class or organisation in the input is a validation error. */
export const FeedbackRequest = z.discriminatedUnion("kind", [
  z.strictObject({ runId: z.uuid(), kind: z.literal("useful") }),
  z.strictObject({ runId: z.uuid(), kind: z.literal("incorrect") }),
  z.strictObject({
    runId: z.uuid(),
    kind: z.literal("suggest_correction"),
    // Postgres `text` cannot hold U+0000: refused here as invalid, or the write fails on every retry.
    correctionText: z
      .string()
      .trim()
      .min(1)
      .max(MAX_CORRECTION_CHARS)
      .refine((text) => !text.includes("\u0000")),
  }),
]);
export type FeedbackRequest = z.infer<typeof FeedbackRequest>;

export const FEEDBACK_MESSAGE = {
  saved: "Thanks, your feedback was saved.",
  refused: "This answer cannot be rated.",
  invalid: "Check the feedback and try again.",
  unavailable: "The service is temporarily unavailable. Please try again.",
} as const;

export interface FeedbackDeps {
  postgrestBaseUrl: string | undefined;
  /** The project's publishable key, sent as `apikey` on every tenant RPC (FAQ-0027, #366). */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

export type EvalDraftOutcome = "not_applicable" | "drafted" | "not_drafted";

export type RateAnswerOutcome =
  | { ok: true; feedbackId: string; evalDraft: EvalDraftOutcome }
  | { ok: false; reason: "invalid" | "refused" | "unavailable"; employeeMessage: string };

function failed(reason: "invalid" | "refused" | "unavailable"): RateAnswerOutcome {
  return { ok: false, reason, employeeMessage: FEEDBACK_MESSAGE[reason] };
}

/**
 * The expert and data class behind a run, read from the caller's own stored conversation. The
 * `question` is the nearest earlier user message, sent only because the draft body names one: the
 * database replaces it with the run's own question (#642), which differs when a second question was
 * sent while this run was still running.
 */
async function draftSource(
  store: Pick<ChatStore, "getRun" | "loadConversation">,
  context: TenantContext,
  runId: string,
): Promise<{ expertKey: string; question: string; dataClass: DataClass; messageId: string } | null> {
  const run = await store.getRun(context, { runId });
  if (!run.ok) return null;
  const history = await store.loadConversation(context, { conversationId: run.value.conversationId });
  if (!history.ok) return null;
  const ordered = [...history.value.messages].sort((a, b) => a.seq - b.seq);
  const answerIndex = ordered.findIndex((m) => m.role === "assistant" && m.runId === runId);
  const answer = ordered[answerIndex];
  if (answer === undefined) return null;
  const question = ordered
    .slice(0, answerIndex)
    .reverse()
    .find((m) => m.role === "user");
  if (question === undefined) return null;
  return {
    expertKey: run.value.expertKey,
    question: question.bodyText,
    dataClass: maxDataClass([question.dataClass, run.value.dataClass]),
    messageId: answer.id,
  };
}

export async function rateAnswer(
  context: TenantContext,
  accessToken: string | null,
  input: unknown,
  deps: FeedbackDeps,
): Promise<RateAnswerOutcome> {
  const request = FeedbackRequest.safeParse(input);
  if (!request.success) return failed("invalid");
  const body = request.data;

  const rpcConfig = {
    postgrestBaseUrl: deps.postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };
  const rated = await withTenantRpc(
    context,
    "rate_answer_v1",
    {
      p_run_id: body.runId,
      p_kind: body.kind,
      p_correction_text: body.kind === "suggest_correction" ? body.correctionText : null,
    },
    accessToken,
    rpcConfig,
  );
  if (!rated.ok) {
    if (rated.kind === "tenancy") return failed("refused");
    if (rated.kind === "backend_failure" && (rated.sqlstate === "22023" || rated.sqlstate === "23514")) {
      return failed("invalid");
    }
    return failed("unavailable");
  }
  const feedbackId = z.uuid().safeParse(rated.data);
  if (!feedbackId.success) return failed("unavailable");

  if (body.kind === "useful" || accessToken === null) {
    return { ok: true, feedbackId: feedbackId.data, evalDraft: "not_applicable" };
  }

  const source = await draftSource(createChatStore({ accessToken }, rpcConfig), context, body.runId);
  if (source === null) return { ok: true, feedbackId: feedbackId.data, evalDraft: "not_drafted" };
  // A second Incorrect on the same message hits the unique pilot index: the draft already exists.
  const drafted = await draftEvalCaseFromFeedback(
    context,
    accessToken,
    {
      expertKey: source.expertKey,
      question: source.question,
      dataClass: source.dataClass,
      rating: body.kind,
      derivedFromRunId: body.runId,
      derivedFromMessageId: source.messageId,
      // Always sent: the SQL default is `must_refuse`, which would mislabel every pilot draft (#446).
      caseType: "answerable",
      ...(body.kind === "suggest_correction" ? { payload: { correction: body.correctionText } } : {}),
    },
    rpcConfig,
  );
  return { ok: true, feedbackId: feedbackId.data, evalDraft: drafted.ok ? "drafted" : "not_drafted" };
}
