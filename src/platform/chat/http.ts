import { ChatRequest } from "@/contracts/chat";
import type { TenantContext } from "@/contracts/tenant-context";
import type { LoadExpertRelease } from "@/platform/agents/expert-release-db";
import { readCappedBody } from "@/platform/identity/http-response";
import { MAX_QUERY_CHARS } from "@/platform/retrieval/search-corpus";
import { SAFE_FAILURE_MESSAGE, type TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";

import type { ChatPreparation, ChatRunDeps, ChatRunOutcome } from "./run-chat";
import { prepareChat, streamChat, within } from "./run-chat";
import { logChatRun, logChatRunFault } from "./run-log";
import { readChatEnvelope, type EnvelopeRejection } from "./envelope";
import { questionTooLongMessage } from "./question-limit";
import { createFrameChannel, sseResponse } from "./stream";
import { resolveExpertAccess, type ExpertAccess } from "./experts";
import type { ExpertCatalog, GatewayBundle, RefusalNotice } from "./deps";
import { ExpertCatalogUnavailable } from "./expert-catalog";
import { STORE_MESSAGE, type StoreFailure } from "./store";

/**
 * `POST /api/chat` — the handler, kept free of framework imports so the whole HTTP surface is unit
 * testable (the route file only wires it, exactly as `api/knowledge/uploads/route.ts` does).
 *
 * The order below is the packet's acceptance list, and each step refuses in the narrowest way that
 * is still safe:
 *
 * 1. **Size, then shape, then identity.** An oversized or non-JSON body never reaches the tenancy
 *    read, so a malformed request cannot be used to probe which tenants exist.
 * 2. **The envelope is strict** (`envelope.ts`): posting `organisationId`, `userId`, `role`, `host`,
 *    `model` or any other key this contract has no place for is a 400, and the rejected key names are
 *    not echoed back — a validation message that lists them is a map of what not to try (plan §8.2).
 *    Nothing is stored or dialled for a request that fails here, which `http.test.ts` asserts by
 *    counting `runDeps` calls.
 * 3. **Tenant and member come from the request's routed host and the verified session only**
 *    (AGENTS.md §4.1, ADR-0006 rule 3): `session()` resolves both, and a handler reads the host from
 *    `request.url`, never from the page-only `x-toi-routed-host` header.
 * 4. **Expert access and every store step before the first frame run before the stream opens**, so
 *    an unpermitted expert, or a conversation, question, run or resume step the store refuses, gets a
 *    status code rather than a 200 that ends with nothing in it (#459). `prepareChat` checks the expert
 *    again, because it is the place the run is actually made — that duplicate is deliberate, not an
 *    accident of layering. Grants that cannot be read are a 503, never a 403. A store refusal maps
 *    through `STORE_STATUS` with `STORE_MESSAGE`'s sentence.
 * 5. **Status codes stop mattering once bytes flow.** After the SSE response is returned, everything
 *    is reported in frames and the run's outcome for logs; a store failure after the first frame ends
 *    in a claim-free `unavailable` template frame, it does not rewrite the status.
 *
 * Error bodies carry a closed reason key and one safe sentence — no tenant id, no table, no SQLSTATE,
 * no provider, no stack (`SAFE_FAILURE_MESSAGE`, `STORE_MESSAGE`, plan §8.2).
 */

export const CHAT_ENVELOPE_MESSAGE: Record<EnvelopeRejection, string> = {
  invalid_envelope: "That request was not understood.",
  no_user_message: "Ask a question to get an answer.",
  question_too_long: questionTooLongMessage(MAX_QUERY_CHARS),
  invalid_question: "That question cannot be used as sent.",
};

/** The contract's own question limit. Were it ever removed, 0 keeps the cap closed, not unbounded. */
const MAX_QUESTION_CHARS = ChatRequest.shape.message.shape.text.maxLength ?? 0;

/**
 * A request body bigger than a chat turn can need, checked before it is parsed. Derived from the
 * question limit so every valid question fits, as `MAX_FEEDBACK_BODY_BYTES` is (PR #309 Round 1 B1):
 * at most 4 UTF-8 bytes per character, doubled as headroom for JSON escaping (a control character
 * escapes to six bytes, `\uXXXX`, which is still under 4 × 2), plus 1 KiB for the ids and keys.
 * It stays on the contract's limit (#581), not search's lower one, so a question that is only too long
 * is read and told so (`question_too_long`, #681) rather than refused as an oversized body.
 */
export const MAX_CHAT_BODY_BYTES = MAX_QUESTION_CHARS * 4 * 2 + 1024;

export type ChatSessionRead =
  | { ok: true; context: TenantContext; accessToken: string | null }
  | { ok: false; reason: TenantFailureReason };

export interface ChatHttpDeps {
  /** Routed host + verified session + membership, in the merged `resolveTenantContext` order. */
  session(request: Request): Promise<ChatSessionRead>;
  /** Built per verified context, so the access token in scope is the caller's and nobody else's. */
  runDeps(context: TenantContext, accessToken: string | null): Omit<ChatRunDeps, "emit" | "grants" | "loadRelease" | "gateway">;
  /**
   * The gateway for this caller's run (#297 D-12), or `null` when it cannot be established, and the
   * turn is `unavailable`. Called only for a run this request executes; nothing is kept between requests.
   */
  gatewayFor(context: TenantContext): Promise<GatewayBundle | null>;
  /** How long `gatewayFor` may take; `GATEWAY_BUILD_TIMEOUT_MS` unless a test says otherwise. */
  gatewayTimeoutMs?: number;
  /**
   * Called once per request, after `session()` (#297 D-2). Both grant reads of a turn use the one
   * catalog it returns, which reads as this caller.
   */
  catalogFor(context: TenantContext, accessToken: string | null): ExpertCatalog;
  /**
   * The published-release read over CONFIG_DB (#297 D-3), or `null` when it is unbound. It holds no
   * token: it is called only for a grant the caller's own read returned, with the context's tenant.
   */
  loadRelease: LoadExpertRelease | null;
  /** Keeps a Worker run alive after the handler returns (Cloudflare `ctx.waitUntil`). */
  waitUntil?: (task: Promise<unknown>) => void;
  maxBodyBytes?: number;
}

/** Building the gateway reads two databases. One that hangs must not hold the stream open. */
export const GATEWAY_BUILD_TIMEOUT_MS = 5_000;

/** The run's gateway. A build that fails or hangs is no gateway, never a partial or an older one. */
async function gatewayOrNull(context: TenantContext, deps: ChatHttpDeps): Promise<GatewayBundle | null> {
  try {
    return await within(deps.gatewayFor(context), deps.gatewayTimeoutMs ?? GATEWAY_BUILD_TIMEOUT_MS, "gateway build timed out");
  } catch {
    // The error is not logged: a driver's text can carry connection detail.
    console.error("chat gateway unavailable", { reason: "build_failed" });
    return null;
  }
}

/** Status by failure reason: `no_session` invites a sign-in, a tenancy refusal says 403, and an
 *  unavailable dependency is 503 — never a 200 with an empty answer where a permission failed. */
const SESSION_STATUS: Partial<Record<TenantFailureReason, number>> = {
  no_session: 401,
  not_a_member: 403,
  membership_not_active: 403,
  reserved_host: 403,
  tenant_not_live: 409,
  unknown_host: 404,
  missing_host: 404,
  malformed_host: 404,
  too_many_labels: 404,
  preview_alias: 404,
  ip_literal: 404,
  backend_failure: 503,
};

/** Status by store failure before the first frame: the same mapping the tenancy refusals use. */
const STORE_STATUS: Record<StoreFailure, number> = {
  refused: 403,
  membership: 401,
  backend: 503,
  not_configured: 503,
};

function json(status: number, body: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Exact-origin check for state-changing chat (plan §4.2 / §9.2.1, upload-session precedent).
 * Sibling tenants share the eTLD+1, so SameSite alone is not enough — Origin must equal this
 * request's own origin, and a missing Origin is refused the same way.
 */
function originMismatch(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return origin !== new URL(request.url).origin;
  } catch {
    return true;
  }
}

function isJsonContentType(header: string | null): boolean {
  if (header === null) return false;
  const media = header.split(";")[0]?.trim().toLowerCase();
  return media === "application/json";
}

function sessionFailure(reason: TenantFailureReason): Response {
  return json(SESSION_STATUS[reason] ?? 400, { error: reason, message: SAFE_FAILURE_MESSAGE[reason] });
}

/** How a request ended without a run: the status the employee got, and why, for logs only. */
export type ChatRefusalOutcome = { kind: "refused_request"; status: number; reason: string };

export interface ChatHandled {
  response: Response;
  /**
   * Settles when the run ends (or at once for a request that never started one). For the caller's
   * logging and for tests; nothing in it is ever rendered (an audit names providers, §9.3).
   */
  outcome: Promise<ChatRunOutcome | ChatRefusalOutcome>;
  /** Frames the transport refused to send: always empty for a correct caller (see `stream.ts`). */
  refusedFrames: () => number;
}

export async function handleChatPost(request: Request, deps: ChatHttpDeps): Promise<Response> {
  const handled = await chatRequest(request, deps);
  return handled.response;
}

/**
 * The same handler with the run's outcome reachable, which is what `http.test.ts` uses to assert that
 * a refused request dialled no store at all and that a delivered answer really was persisted first.
 */
export async function chatRequest(request: Request, deps: ChatHttpDeps): Promise<ChatHandled> {
  // Origin and content-type before any body work: a cross-site text/plain POST must not run a turn
  // as the victim (Round-1 B1). application/json is the CSRF stand-in for this JSON API (§9.2.1).
  if (originMismatch(request)) {
    return refused(
      json(403, {
        error: "origin_mismatch",
        message: "This request did not come from this workspace.",
      }),
      "origin_mismatch",
    );
  }
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return refused(
      json(415, {
        error: "unsupported_media_type",
        message: "Send a JSON body.",
      }),
      "unsupported_media_type",
    );
  }

  // The same bounded read as the feedback route: a declared oversize is refused before the body is
  // read; otherwise bytes are counted as they stream and the read is cancelled past the cap, so a
  // body with no Content-Length, or one that understates it, is never buffered in full.
  let raw: string | null;
  try {
    raw = await readCappedBody(request, deps.maxBodyBytes ?? MAX_CHAT_BODY_BYTES);
  } catch {
    return refused(json(400, { error: "invalid_envelope", message: CHAT_ENVELOPE_MESSAGE.invalid_envelope }), "unreadable_body");
  }
  if (raw === null) {
    return refused(json(413, { error: "invalid_envelope", message: CHAT_ENVELOPE_MESSAGE.invalid_envelope }), "oversized_body");
  }

  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return refused(json(400, { error: "invalid_envelope", message: CHAT_ENVELOPE_MESSAGE.invalid_envelope }), "unparsable_body");
  }

  // Shape before identity: an unreadable envelope must not cost a tenant lookup, and the run deps are
  // never built for it, so no store call and no model call can happen for a malformed request.
  const envelope = readChatEnvelope(body);
  if (!envelope.ok) {
    return refused(
      json(400, { error: envelope.reason, message: CHAT_ENVELOPE_MESSAGE[envelope.reason] }),
      envelope.reason,
    );
  }

  const session = await deps.session(request);
  if (!session.ok) {
    const response = sessionFailure(session.reason);
    return refused(response, session.reason);
  }
  const { context, accessToken } = session;

  const catalog = deps.catalogFor(context, accessToken);

  // Pre-flight expert check, before any bytes are committed to a stream.
  let access: ExpertAccess;
  try {
    access = await resolveExpertAccess({
      context,
      expertKey: envelope.request.expertKey,
      projectId: envelope.request.projectId ?? null,
      catalog,
      loadRelease: deps.loadRelease,
    });
  } catch (error) {
    return catalogUnavailable(error);
  }
  if (!access.ok) {
    const notice: RefusalNotice = access.notice;
    return refused(json(403, { error: notice.key, message: notice.message }), notice.key);
  }

  // Every store step before the first frame, before any bytes are committed to a stream (#459).
  const input = { context, request: envelope.request };
  const baseDeps = {
    ...deps.runDeps(context, accessToken),
    grants: (ctx: TenantContext) => catalog.grants(ctx),
    loadRelease: deps.loadRelease,
  };
  let preparation: ChatPreparation;
  try {
    preparation = await prepareChat(input, baseDeps);
  } catch (error) {
    return catalogUnavailable(error);
  }
  if (!preparation.ok) {
    if ("notice" in preparation) {
      const { notice } = preparation;
      return refused(json(403, { error: notice.key, message: notice.message }), notice.key);
    }
    const { failure } = preparation.outcome;
    logChatRun(preparation.outcome);
    return refusedWith(json(STORE_STATUS[failure], { error: failure, message: STORE_MESSAGE[failure] }), preparation.outcome);
  }

  const channel = createFrameChannel();
  const { prepared } = preparation;
  const run = async (): Promise<ChatRunOutcome> => {
    // A replay executes nothing (#605), so it needs no gateway.
    const gateway = prepared.replayed ? null : await gatewayOrNull(context, deps);
    return streamChat(input, prepared, { ...baseDeps, gateway, emit: (frame) => channel.push(frame) });
  };
  const outcome = run().finally(() => {
    // The channel closes whatever happened, so a fault inside the run cannot leave the employee's
    // browser waiting on a stream that will never carry an answer.
    channel.close();
  });
  // A Worker may answer the request before the run finishes; without this the run could be cut off
  // between the retrieval and the durable write, which is the worst place to be interrupted (F22).
  // The run's one log record is written inside the same task, so it is not cut off either.
  const finished = outcome.then((result) => {
    logChatRun(result);
    return result;
  }, () => logChatRunFault(prepared.run));
  deps.waitUntil?.(finished);

  const sse = sseResponse(channel);
  return { response: sse.response, outcome, refusedFrames: () => sse.refused.length };
}

/** Grants or the release that could not be read: a 503 before the stream opens. Any other error is not ours to answer. */
function catalogUnavailable(error: unknown): ChatHandled {
  if (!(error instanceof ExpertCatalogUnavailable)) throw error;
  return refused(sessionFailure("backend_failure"), `expert_catalog_${error.kind}`);
}

function refused(response: Response, reason: string): ChatHandled {
  return refusedWith(response, { kind: "refused_request", status: response.status, reason });
}

/** A status-code refusal whose outcome for logs is the given one (a store failure keeps its stage). */
function refusedWith(response: Response, outcome: ChatRunOutcome | ChatRefusalOutcome): ChatHandled {
  return { response, outcome: Promise.resolve(outcome), refusedFrames: () => 0 };
}
