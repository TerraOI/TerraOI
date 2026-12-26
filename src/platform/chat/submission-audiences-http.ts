import { z } from "zod";

import { readCappedBody } from "@/platform/identity/http-response";
import { createSubmissionRpcClient, type SubmissionAudience, type SubmissionRpcFailureKind } from "@/platform/knowledge/submission-rpc";

import { fail, json, originMismatch, sessionFailure, type FeedbackHttpDeps } from "./feedback-http";

/**
 * `POST /knowledge/submissions/audiences`: the audiences the server allows for one of the caller's own
 * runs, for the "Save as knowledge" form (T-302; FAQ-0018, FAQ-0025, FAQ-0026).
 *
 * The body is the run id and nothing else: the schema is strict, so an organisation, a citation list or
 * a data class there is a 422. The organisation comes from the verified session and the read runs with
 * the user's own token. It is a POST so the run id stays out of the address, with the same origin
 * check, order and deps as `POST /chat/feedback`. It decides nothing: the database does, and checks the
 * choice again on submit.
 *
 * `error: "refused"` means this run cannot be saved by this caller now: a cited source is no longer
 * readable (42501), or the run is not their answered or partial run (22023). The two are not told
 * apart, so a guessed run id learns nothing.
 */

const AudiencesRequest = z.strictObject({ runId: z.uuid() });
const MAX_BODY_BYTES = 1024;

/** One audience as the form shows it. `id` is the collection the submission would name. */
export interface AudienceChoice {
  id: string;
  label: string;
  allowed: boolean;
  refusedReason?: string;
}

const REFUSED_MESSAGE = "This answer cannot be saved as knowledge.";
const UNAVAILABLE_MESSAGE = "The service is temporarily unavailable. Please try again.";
const SPAN_PROJECTS_MESSAGE =
  "The sources this answer cites belong to different projects, so no audience can hold it and it cannot be saved.";

const REFUSED_KINDS: readonly SubmissionRpcFailureKind[] = ["tenancy", "rejected", "constraint"];

function choice(row: SubmissionAudience): AudienceChoice {
  // Who would be able to read it, in words: the collection's name alone does not say.
  const label = `${row.collectionName} (${row.projectId === null ? "everyone in this workspace" : "members of its project"})`;
  if (row.allowed) return { id: row.collectionId, label, allowed: true };
  return {
    id: row.collectionId,
    label,
    allowed: false,
    refusedReason:
      row.refusedReason === "sources_span_projects"
        ? "the sources belong to different projects"
        : "not allowed by this answer's sources or data class",
  };
}

export async function handleSubmissionAudiencesPost(request: Request, deps: FeedbackHttpDeps): Promise<Response> {
  if (originMismatch(request)) {
    return fail(403, "origin_mismatch", "This request did not come from this workspace.");
  }
  const media = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/json") return fail(415, "unsupported_media_type", "Send a JSON body.");

  let raw: string | null;
  try {
    raw = await readCappedBody(request, MAX_BODY_BYTES);
  } catch {
    // The body broke off, so this is a bad request. One that arrives whole but is not valid is a 422 (#470).
    return fail(400, "invalid", REFUSED_MESSAGE);
  }
  if (raw === null) return fail(413, "invalid", REFUSED_MESSAGE);
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return fail(422, "invalid", REFUSED_MESSAGE);
  }
  const parsed = AudiencesRequest.safeParse(body);
  if (!parsed.success) return fail(422, "invalid", REFUSED_MESSAGE);

  const session = await deps.session(request);
  if (!session.ok) return sessionFailure(session.reason);
  if (session.accessToken === null) return sessionFailure("no_session");

  const outcome = await createSubmissionRpcClient(deps.rpc).audiences({
    context: session.context,
    accessToken: session.accessToken,
    agentRunId: parsed.data.runId,
  });
  if (!outcome.ok) {
    return REFUSED_KINDS.includes(outcome.kind)
      ? fail(403, "refused", REFUSED_MESSAGE)
      : fail(503, "unavailable", UNAVAILABLE_MESSAGE);
  }
  const spans = outcome.audiences.some((row) => !row.allowed && row.refusedReason === "sources_span_projects");
  return json(200, {
    ok: true,
    audiences: outcome.audiences.map(choice),
    ...(spans ? { refusal: SPAN_PROJECTS_MESSAGE } : {}),
  });
}
