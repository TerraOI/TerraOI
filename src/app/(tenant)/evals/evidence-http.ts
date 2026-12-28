import { PassagesRequest, type PassagesAnswer, type SearchAnswer } from "@/components/evals/evidence-passages";
import type { TenantContext } from "@/contracts/tenant-context";
import { listAuthorizedExperts } from "@/platform/agents/list-authorized-experts";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";
import { readEvalSourceChunks } from "@/platform/evals/source-chunks";
import { readCappedBody } from "@/platform/identity/http-response";
import { createExactLookupClient } from "@/platform/retrieval/exact-lookup";
import { planCorpusQuery, type QueryPlanResult } from "@/platform/retrieval/query-plan";
import { createSearchCorpusClient } from "@/platform/retrieval/search-corpus";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { fail, json, sameOrigin, type DecisionHttpDeps } from "./review-http";
import { NOT_AVAILABLE_MESSAGE } from "./review-view";

/**
 * `POST /evals/[caseId]/evidence/passages` (T-303, ADR-0018 slice 4): find a passage, or open a document at
 * one. Order: exact Origin, JSON content type, bounded body, strict body shape, verified session, then the
 * reads. It is a POST so that the words searched for stay out of the address and its logs. It changes
 * nothing, so it takes no CSRF token, like the full text of a waiting document (ADR-0022).
 *
 * Every read runs as the signed-in reviewer, and SQL decides what they may see. A search needs a case they
 * may review, because the case names the expert. Opening a document does not depend on the case.
 */

type PassagesDeps = Pick<DecisionHttpDeps, "session" | "rpc">;
type Caller = { context: TenantContext; accessToken: string };

/** Room for 200 characters, each escaped as `\uXXXX`, and the keys. */
const MAX_BODY_BYTES = 4096;
const MAX_HITS = 12;
const EXCERPT_CHARS = 300;
const EXCERPT_LEAD = 80;

const INVALID_MESSAGE = "This search or position is not valid.";
const UNAVAILABLE_MESSAGE = "The documents could not be read because the service is unavailable. Please try again.";
const FORBIDDEN_MESSAGE = "You do not have permission to read these documents.";
/** One answer for every reason, so that it reveals none. */
const PASSAGE_UNAVAILABLE_MESSAGE =
  "There is nothing to show here. The document may have been replaced or withdrawn, you may not have access to it, or it may end before this place.";

const unavailable = () => fail(503, "unavailable", UNAVAILABLE_MESSAGE);
const forbidden = () => fail(403, "not_permitted", FORBIDDEN_MESSAGE);

export async function handlePassagesPost(request: Request, caseId: string, deps: PassagesDeps): Promise<Response> {
  if (!sameOrigin(request)) return fail(403, "origin_mismatch", "This request did not come from this workspace.");
  const media = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/json") return fail(415, "unsupported_media_type", "Send a JSON body.");

  let raw: string | null;
  try {
    raw = await readCappedBody(request, MAX_BODY_BYTES);
  } catch {
    // The body broke off, so this is a bad request. One that arrives whole but is not valid is a 422 (#470).
    return fail(400, "invalid", INVALID_MESSAGE);
  }
  if (raw === null) return fail(413, "too_large", "The request is too large.");
  let posted: unknown;
  try {
    posted = JSON.parse(raw);
  } catch {
    posted = null;
  }
  const body = PassagesRequest.safeParse(posted);
  if (!body.success) return fail(422, "invalid", INVALID_MESSAGE);

  const session = await deps.session(request);
  if (!session.ok) {
    const status = session.reason === "no_session" ? 401 : session.reason === "backend_failure" ? 503 : 403;
    return fail(status, session.reason, SAFE_FAILURE_MESSAGE[session.reason]);
  }
  const { context, accessToken } = session;
  if (accessToken === null) return unavailable();
  const caller = { context, accessToken };
  return body.data.action === "search"
    ? search(caller, caseId, body.data.words, deps.rpc)
    : open(caller, body.data, deps.rpc);
}

async function search(caller: Caller, caseId: string, words: string, rpc: PassagesDeps["rpc"]): Promise<Response> {
  const { context, accessToken } = caller;
  const [read, listed] = await Promise.all([
    getEvalCaseReview(context, accessToken, caseId, rpc),
    listAuthorizedExperts(context, accessToken, rpc),
  ]);
  if (!read.ok) return read.reason === "tenancy" ? forbidden() : unavailable();
  if (read.case === null) return fail(404, "not_available", NOT_AVAILABLE_MESSAGE);
  if (!listed.ok) return listed.reason === "tenancy" ? forbidden() : unavailable();

  // Any status: a case is reviewed before its expert is published. The service only narrows the search.
  // An expert the tenant no longer has leaves it out, and everything the reviewer may read is searched.
  const { expertKey } = read.case;
  const service = listed.experts.find((expert) => expert.expertKey === expertKey)?.serviceKey;
  const plan = await planCorpusQuery(
    { context, accessToken, originalQuery: words, serviceKeys: service === undefined ? [] : [service], limit: MAX_HITS },
    { exact: createExactLookupClient(rpc), hybrid: createSearchCorpusClient(rpc) },
  );
  const found = foundBy(plan);
  if (typeof found === "string") return found === "forbidden" ? forbidden() : unavailable();
  const answer: SearchAnswer = {
    hits: found.map(({ sourceVersionId, chunkId, locator, bodyText, dataClass, matchKind }) => ({
      sourceVersionId,
      chunkId,
      page: typeof locator.page === "number" ? locator.page : null,
      section: typeof locator.section === "string" ? locator.section : null,
      table: typeof locator.table === "string" ? locator.table : null,
      excerpt: excerptOf(bodyText, words),
      dataClass,
      byFileName: matchKind === "filename",
    })),
    more: found.length >= MAX_HITS,
    narrowed: service !== undefined,
  };
  return json(200, answer);
}

type Found = Pick<
  Extract<QueryPlanResult, { lane: "exact" }>["hits"][number],
  "sourceVersionId" | "chunkId" | "locator" | "bodyText" | "dataClass"
> & { matchKind?: string };

/** What the plan found. A search that failed is never reported as one that found nothing. */
function foundBy(plan: QueryPlanResult): readonly Found[] | "forbidden" | "unavailable" {
  if (!plan.ok) {
    const reason = plan.exact.ok ? null : plan.exact.refusal.reason;
    return reason === "tenancy" || reason === "scope_claim" ? "forbidden" : "unavailable";
  }
  if (plan.lane === "exact") return plan.hits;
  const { hybrid } = plan;
  if (hybrid.ok) return hybrid.evidence;
  if (hybrid.status === "index_unavailable" || hybrid.status === "backend_failure") {
    const reason = hybrid.refusal?.reason;
    return reason === "tenancy" || reason === "scope_claim" ? "forbidden" : "unavailable";
  }
  // The phrase search finds text the word search does not, so "nothing" is not known when it failed.
  return plan.exactSkipped ? "unavailable" : [];
}

/** The part of a passage around the words found, or its start. */
export function excerptOf(text: string, words: string): string {
  if (text.length <= EXCERPT_CHARS) return text;
  const lower = text.toLowerCase();
  const wanted = [words, ...words.split(/\s+/).filter((word) => word.length > 2)];
  const at = wanted.map((phrase) => lower.indexOf(phrase.toLowerCase())).find((index) => index >= 0) ?? 0;
  const start = Math.max(0, Math.min(at - EXCERPT_LEAD, text.length - EXCERPT_CHARS));
  const end = start + EXCERPT_CHARS;
  // A cut can leave half a surrogate pair at either end.
  const piece = text.slice(start, end).replace(/^\p{Surrogate}|\p{Surrogate}$/gu, "");
  return `${start > 0 ? "…" : ""}${piece}${end < text.length ? "…" : ""}`;
}

async function open(
  { context, accessToken }: Caller,
  { sourceVersionId, start }: Extract<PassagesRequest, { action: "open" }>,
  rpc: PassagesDeps["rpc"],
): Promise<Response> {
  const read = await readEvalSourceChunks(context, accessToken, { sourceVersionId, start }, rpc);
  if (!read.ok) return read.reason === "tenancy" ? forbidden() : unavailable();
  if (read.source === null) return fail(404, "passage_unavailable", PASSAGE_UNAVAILABLE_MESSAGE);
  const { fileName, versionNumber, chunks, nextIndex } = read.source;
  const answer: PassagesAnswer = { fileName, versionNumber, passages: [...chunks], nextIndex };
  return json(200, answer);
}
