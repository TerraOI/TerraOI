import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";

import {
  SAFE_TENANT_RPC_MESSAGE,
  withTenantRpc,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

import type { EvalCaseReview } from "./eval-case-review";
import { isStaleCase, STALE_CASE_MESSAGE } from "./review-eval-case";
import { sharesPassageText } from "./shared-text";
import { readEvalSourceChunks } from "./source-chunks";

/**
 * Approving a case with the evidence that supports it (`approve_eval_case_with_evidence_v2`, ADR-0018).
 * The database decides: it checks every passage and quote, and derives the span, data class, project scope,
 * reviewer and time. Nothing here can assert one of those.
 *
 * Only the SQLSTATE comes back, and most refusals share one. So the quoted passages are read and checked
 * first, which can name the faults a reviewer can fix, and is the only check for copied text.
 */

export interface ApproveWithEvidenceDeps {
  postgrestBaseUrl?: string;
  /** The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret key. */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

/** White space of any kind, including the zero-width characters `\s` leaves out. The SQL rule is the same. */
export const NOT_BLANK = /[^\s\u200B-\u200D\u2060]/;
/** PostgreSQL text holds neither half a surrogate pair nor a null character. */
export const storable = (text: string) => !text.includes("\0") && !/\p{Surrogate}/u.test(text);

/** One quote as the reviewer picked it. Strict: a span, class or reviewer sent with it is an error. */
export const EvidenceQuote = z.strictObject({
  sourceVersionId: z.uuid(),
  chunkId: z.uuid(),
  /** An exact piece of the chunk's text. Never trimmed or normalised. The limit is in UTF-16 units, which `max` does not count. */
  quotedText: z.string().refine((text) => text.length <= 4000 && NOT_BLANK.test(text) && storable(text)),
});
export type EvidenceQuote = z.infer<typeof EvidenceQuote>;
export const EvidenceQuotes = z.array(EvidenceQuote).min(1).max(10);

export const APPROVE_WITH_EVIDENCE_MESSAGE = {
  evidence_invalid: "Attach between 1 and 10 quotes, each of 1 to 4,000 characters taken from a passage.",
  not_permitted:
    "This case cannot be approved by you with this evidence. You may not have permission to approve it, it may be your own draft or no longer available to you, or a passage you quoted may no longer be available to you.",
  source_revoked:
    "This case cannot be approved because a source it names was revoked. Reject it, and draft a new case.",
  not_accepted:
    "The approval was not accepted. The case may already have a decision or take no evidence, or the evidence does not fit it: each quote must match its passage exactly, and together they must cover every source the case names, come from one project, and include a source of the case's own data class if the case is confidential.",
  stale_case: STALE_CASE_MESSAGE,
} as const;

export type ApproveWithEvidenceOutcome =
  | { ok: true }
  | {
      ok: false;
      /**
       * `evidence_invalid`: the quotes are not in the expected form; nothing was sent.
       * `not_permitted` (42501): no permission, their own draft, a case they cannot see, or a passage they
       *   may not cite, a replaced version included. SQL does not say which, on purpose.
       * `source_revoked` (23514): only rejecting the case is left.
       * `not_accepted` (22023): not open, takes no evidence, or the evidence does not fit.
       * `stale_case` (22023 with that detail): decided or edited since the reviewer read it.
       * `tenancy`: not an active member of this organisation.
       */
      reason: keyof typeof APPROVE_WITH_EVIDENCE_MESSAGE | TenantRpcFailure["kind"];
      employeeMessage: string;
    }
  /** Found before the approval was sent. */
  | ({ ok: false } & EvidenceProblem);

const refused = (reason: keyof typeof APPROVE_WITH_EVIDENCE_MESSAGE): ApproveWithEvidenceOutcome => ({
  ok: false,
  reason,
  employeeMessage: APPROVE_WITH_EVIDENCE_MESSAGE[reason],
});

/**
 * Read the quoted passages as this reviewer, check the quotes and the case's own text, and approve.
 * `evalCase` is the case as the server just read it (`getEvalCaseReview`), never as the browser sent it.
 */
export async function approveEvalCaseWithEvidence(
  context: TenantContext,
  accessToken: string,
  input: {
    evalCase: Pick<EvalCaseReview, "id" | "question" | "payload">;
    /** The revision of the page the reviewer decided on. */
    revision: number;
    evidence: ReadonlyArray<EvidenceQuote>;
  },
  deps: ApproveWithEvidenceDeps,
): Promise<ApproveWithEvidenceOutcome> {
  const evidence = EvidenceQuotes.safeParse(input.evidence);
  if (!evidence.success) return refused("evidence_invalid");
  // The answer SQL gives for an id that names no case.
  if (!z.uuid().safeParse(input.evalCase.id).success) return refused("not_permitted");

  const reads = await Promise.all(
    evidence.data.map(async ({ sourceVersionId, chunkId }) => ({
      sourceVersionId,
      chunkId,
      read: await readEvalSourceChunks(context, accessToken, { sourceVersionId, start: { chunkId }, limit: 1 }, deps),
    })),
  );
  const passages: { sourceVersionId: string; chunkId: string; text: string }[] = [];
  for (const { sourceVersionId, chunkId, read } of reads) {
    if (!read.ok) {
      // The position is ours, not the reviewer's, so a refusal of it is a fault here.
      const reason = read.reason === "position_invalid" ? "backend_failure" : read.reason;
      return { ok: false, reason, employeeMessage: SAFE_TENANT_RPC_MESSAGE[reason] };
    }
    const text = read.source?.chunks[0]?.text;
    if (text !== undefined) passages.push({ sourceVersionId, chunkId, text });
  }
  const problem = evidenceProblem(input.evalCase, evidence.data, passages);
  if (problem !== null) return { ok: false, ...problem };

  const outcome = await withTenantRpc(
    context,
    "approve_eval_case_with_evidence_v2",
    { p_case_id: input.evalCase.id, p_revision: input.revision, p_evidence: evidence.data },
    accessToken,
    { postgrestBaseUrl: deps.postgrestBaseUrl, publishableKey: deps.publishableKey, fetchImpl: deps.fetchImpl },
  );

  if (!outcome.ok) {
    if (isStaleCase(outcome)) return refused("stale_case");
    if (outcome.kind === "tenancy" && outcome.sqlstate === "42501") return refused("not_permitted");
    if (outcome.kind === "backend_failure" && outcome.sqlstate === "23514") return refused("source_revoked");
    if (outcome.kind === "backend_failure" && outcome.sqlstate === "22023") return refused("not_accepted");
    return { ok: false, reason: outcome.kind, employeeMessage: SAFE_TENANT_RPC_MESSAGE[outcome.kind] };
  }
  // Void RPC: PostgREST returns 204 or null. Anything else is not a success we recognise.
  if (outcome.data !== null && outcome.data !== undefined) {
    return { ok: false, reason: "backend_failure", employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure };
  }
  return { ok: true };
}

export const EVIDENCE_PROBLEM_MESSAGE = {
  passage_unavailable: "A passage you quoted is not available. Choose it again.",
  quote_not_found: "A quote does not match the text of its passage. Select the text again.",
  text_copied:
    "This case repeats a long piece of a quoted passage word for word. Reject it, and draft it again in your own words.",
} as const;

export interface EvidenceProblem {
  reason: keyof typeof EVIDENCE_PROBLEM_MESSAGE;
  /** The first quote at fault, by its place in the list; null when the fault is the case's own text. */
  quoteIndex: number | null;
  employeeMessage: string;
}

/**
 * What can be said before approving, or null. `approveEvalCaseWithEvidence` runs it. `passages` are the
 * quoted chunks as the server just read them for this reviewer, never text the browser sent.
 */
export function evidenceProblem(
  evalCase: Pick<EvalCaseReview, "question" | "payload">,
  evidence: ReadonlyArray<EvidenceQuote>,
  passages: ReadonlyArray<{ sourceVersionId: string; chunkId: string; text: string }>,
): EvidenceProblem | null {
  const problem = (reason: EvidenceProblem["reason"], quoteIndex: number | null): EvidenceProblem => ({
    reason,
    quoteIndex,
    employeeMessage: EVIDENCE_PROBLEM_MESSAGE[reason],
  });
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const quoted: string[] = [];
  for (const [i, quote] of evidence.entries()) {
    const passage = passages.find(
      (p) => same(p.sourceVersionId, quote.sourceVersionId) && same(p.chunkId, quote.chunkId),
    );
    if (passage === undefined) return problem("passage_unavailable", i);
    if (!passage.text.includes(quote.quotedText)) return problem("quote_not_found", i);
    quoted.push(passage.text);
  }

  const { payload } = evalCase;
  const caseTexts = [
    evalCase.question,
    ...(payload.expectedAnswerPoints ?? []),
    ...(payload.forbiddenClaims ?? []),
    payload.expectedSource ?? "",
  ];
  return sharesPassageText(caseTexts, quoted) ? problem("text_copied", null) : null;
}
