import type { DataClass } from "@/contracts/data-class";
import type { ProviderKey } from "@/contracts/keys";
import type { TaskClass } from "@/contracts/provider-route";

import { MAX_QUOTA_HOLD_MS, type ProviderEndpoint } from "./config";
import type { EmbeddingAdapter } from "./embed";
import { answersProbe } from "./provider-probes";

/**
 * The M1 provider adapters (plan §12.4 rows 1–2 "Local box contract", plus the `verify` provider of
 * issue #9). This folder is the only place in the repository that reaches a model provider
 * (AGENTS.md §4.3), and there is **no provider SDK**: the dependency count stays zero and every
 * adapter is plain `fetch` against the provider's REST shape. DeepSeek/OpenRouter arrive with T-314;
 * Claude lands here with T-115f (#46), because a `verify` chain that starts at a provider with no
 * adapter degrades every answer to `partial`.
 *
 * Two rules live in this file:
 *
 * 1. **A provider's own error body stops here.** It can carry a key, an internal URL, a model id or
 *    a tenant fragment (plan §12.2, §9.3). The adapter classifies it into a closed failure kind and
 *    carries at most the HTTP status code; nothing else travels out, so nothing can leak into a
 *    run record, a log line or an employee-visible message.
 * 2. **`possiblyBilled` is decided by the one party that knows whether the request was sent.** A
 *    connection that was certainly never made is free; any other connection error, a timeout or a
 *    5xx may already be spent (§12.3, "ambiguous timeouts count as potentially billed"; #703 E3).
 */

export type ProviderFailureKind =
  | "connection"
  | "timeout"
  | "rate_limited"
  | "server_error"
  | "context_overflow"
  | "invalid_output"
  /**
   * Issue #87: the provider answered with no finish signal (`finishReason: "unknown"`), under the
   * output cap, and the text failed its schema. It may have been cut off rather than malformed, so it
   * is not reported as `invalid_output`; the chain advances exactly as it would for one. Set by the
   * gateway's parse step, never by an adapter.
   */
  | "possibly_truncated"
  | "provider_denied"
  /**
   * The request itself is wrong — a required field this gateway builds is missing. Nothing was sent
   * and nothing can be billed, and the provider is not at fault: classifying it as
   * `provider_denied`/`provider_unavailable` would feed the circuit breaker and report our own wiring
   * bug as an outage (plan §12.4 chain-walking rule (b)). The chain must stop, not fail over.
   */
  | "invalid_request";

export interface ModelMessage {
  role: "system" | "user" | "assistant";
  text: string;
}

export interface AdapterCallRequest {
  /** Stable per (run, chain position, call): the metering idempotency key (§12.3). */
  attemptId: string;
  /**
   * The model this call must ask the provider for. The route layer resolves it per task: for a
   * `verify` task it is the **evaluated verifier model**, deliberately not the endpoint's composing
   * model (plan §12.4 rule (e)). An adapter that ignored this and sent `options.endpoint.model` would
   * ask the model that wrote the answer to verify it, and the audit row would then report the
   * composer — so a request naming no model is refused here rather than defaulted.
   */
  model: string;
  task: TaskClass;
  /** Informational: clearance is decided *before* the call, and the adapter must not branch on it. */
  dataClass: DataClass;
  messages: readonly ModelMessage[];
  maxOutputUnits: number;
  timeoutMs: number;
}

export type AdapterCallOutcome =
  | {
      ok: true;
      text: string;
      model: string;
      /**
       * `"stop"` or `"length"` only from a field the provider is verified to return (published
       * response shape plus a recorded staging response); otherwise `"unknown"`, which the gateway
       * treats as possibly truncated (issue #87).
       */
      finishReason: "stop" | "length" | "unknown";
      usage?: { inputUnits: number; outputUnits: number };
    }
  | {
      ok: false;
      kind: ProviderFailureKind;
      possiblyBilled: boolean;
      statusCode?: number;
      /** With `rate_limited`: how long the provider said to stay away; absent means it did not say. */
      quotaHoldMs?: number;
    };

type FinishReason = Extract<AdapterCallOutcome, { ok: true }>["finishReason"];

/**
 * The OpenAI-compatible `finish_reason` (local box, DeepSeek, OpenRouter). Only a value that says the
 * text is whole is `"stop"`: the interruptions these providers document (`content_filter`,
 * `tool_calls`, `error`, `aborted`, …), a null, an absent field and a value added later are all
 * `"unknown"`, so a cut-off answer is never recorded as complete (issue #87).
 */
function openAiFinishReason(reported: unknown): FinishReason {
  return reported === "stop" || reported === "length" ? reported : "unknown";
}

/**
 * Anthropic's `stop_reason`. `max_tokens` and `model_context_window_exceeded` are both documented as
 * truncation; `tool_use`, `pause_turn`, `refusal` and anything unrecognised are `"unknown"`.
 */
function claudeFinishReason(reported: unknown): FinishReason {
  switch (reported) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    default:
      return "unknown";
  }
}

export interface ProviderAdapter {
  readonly providerKey: ProviderKey;
  complete(request: AdapterCallRequest): Promise<AdapterCallOutcome>;
  /** F37 health endpoint; absent means "unknown", which the gateway reads as unhealthy. */
  health?(): Promise<boolean>;
}

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A request that names no model is a wiring bug, not a default: falling back to the endpoint's
 * composing model is exactly how rule (e) gets silently undone, so the adapter sends nothing.
 */
function modelOf(request: AdapterCallRequest): string | undefined {
  return typeof request.model === "string" && request.model.length > 0 ? request.model : undefined;
}

const CONTEXT_OVERFLOW_MARKERS = [
  "context",
  "too long",
  "maximum length",
  "input length",
  "token limit",
];

/** Classify an HTTP status. `observedText` is untrusted provider output: classify, never return. */
export function classifyStatus(
  status: number,
  observedText: string,
): { kind: ProviderFailureKind; possiblyBilled: boolean } {
  const text = observedText.toLowerCase();
  if (status === 429) return { kind: "rate_limited", possiblyBilled: false };
  if (status === 401 || status === 403) return { kind: "provider_denied", possiblyBilled: false };
  if (status === 400 && CONTEXT_OVERFLOW_MARKERS.some((marker) => text.includes(marker))) {
    return { kind: "context_overflow", possiblyBilled: false };
  }
  if (status >= 500) return { kind: "server_error", possiblyBilled: true };
  // A request this provider refuses (bad shape, unknown model, quota policy) is a provider-side
  // rejection: advance the chain, and assume nothing was generated.
  return { kind: "provider_denied", possiblyBilled: false };
}

/**
 * The window a `Retry-After` header names, as seconds or as an HTTP date. Anything else is no answer:
 * the configured window then applies. The circuit book caps it (#533).
 */
function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const at = /^[A-Z][a-z]{2}, /.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

type FailedOutcome = Extract<AdapterCallOutcome, { ok: false }>;

/** The outcome of a refused HTTP reply: its class, its status and, for a 429, the window it named. */
function httpFailure(
  response: Response,
  failure: Pick<FailedOutcome, "kind" | "possiblyBilled" | "quotaHoldMs">,
): FailedOutcome {
  const quotaHoldMs = failure.quotaHoldMs ?? (failure.kind === "rate_limited" ? retryAfterMs(response) : undefined);
  return {
    ok: false,
    ...failure,
    statusCode: response.status,
    ...(quotaHoldMs === undefined ? {} : { quotaHoldMs }),
  };
}

function classifyThrown(error: unknown): { kind: ProviderFailureKind; possiblyBilled: boolean } {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    // The request left the process, so the provider may have generated and billed it (§12.3).
    return { kind: "timeout", possiblyBilled: true };
  }
  // Owner, 2026-12-22 (#703 E3): free only when it is certain that no connection was made. An error
  // that does not say, which is every one the Workers runtime throws, counts as possibly billed.
  return { kind: "connection", possiblyBilled: !neverConnected(error) };
}

/** What Node reports when the address was not found or refused the connection: nothing was sent. */
const NEVER_CONNECTED_CODES: ReadonlySet<unknown> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * True only when the cause `fetch` attached names one of those codes. Where several addresses were
 * tried, every one of them must: a reset on one may have come after the request was sent.
 */
function neverConnected(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  if (typeof cause !== "object" || cause === null) return false;
  const tried: unknown = (cause as { errors?: unknown }).errors;
  const causes: readonly unknown[] = Array.isArray(tried) && tried.length > 0 ? tried : [cause];
  return causes.every(
    (one) => typeof one === "object" && one !== null && NEVER_CONNECTED_CODES.has((one as { code?: unknown }).code),
  );
}

async function readOutcomeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function post(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: FetchImpl,
): Promise<Response | { failure: { kind: ProviderFailureKind; possiblyBilled: boolean } }> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { failure: classifyThrown(error) };
  }
}

/**
 * Provider-reported usage is untrusted. A count that is negative, fractional, non-finite or past the
 * safe integer range is no count: settlement refuses it, and a good answer would be lost with it.
 * Reporting no usage instead makes the gateway settle the attempt at its reserved maximum (§12.3).
 */
function isUnitCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usageOf(reported: unknown): { inputUnits: number; outputUnits: number } | undefined {
  if (typeof reported !== "object" || reported === null) return undefined;
  const record = reported as Record<string, unknown>;
  const inputUnits = record["prompt_tokens"] ?? record["input_tokens"];
  const outputUnits = record["completion_tokens"] ?? record["output_tokens"];
  if (!isUnitCount(inputUnits) || !isUnitCount(outputUnits)) return undefined;
  return { inputUnits, outputUnits };
}

export interface LocalBoxAdapterOptions {
  endpoint: ProviderEndpoint;
  /** Tunnel base URL from deployment configuration; the box is reachable inbound only (§13). */
  baseUrl: string;
  /**
   * The Cloudflare Access service token, read from the deployment's secrets at call time
   * (`wrangler secret`, plan §12.4 "Local box contract"). It is never stored in the repository and
   * never written to a log; absent means "do not send anything".
   */
  secrets: () => { tokenId: string; tokenSecret: string } | undefined;
  fetchImpl?: FetchImpl;
}

export function createLocalBoxAdapter(options: LocalBoxAdapterOptions): ProviderAdapter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const headersOf = (): Record<string, string> | undefined => {
    const secrets = options.secrets();
    if (secrets === undefined) return undefined;
    return {
      "content-type": "application/json",
      // The only two headers Cloudflare Access reads a service token from. Under any other name the
      // edge sees an unauthenticated request and refuses it before it reaches the box.
      "CF-Access-Client-Id": secrets.tokenId,
      "CF-Access-Client-Secret": secrets.tokenSecret,
    };
  };

  return {
    providerKey: options.endpoint.providerKey,
    async complete(request) {
      const headers = headersOf();
      if (headers === undefined) return { ok: false, kind: "provider_denied", possiblyBilled: false };
      const model = modelOf(request);
      if (model === undefined) return { ok: false, kind: "invalid_request", possiblyBilled: false };

      const response = await post(
        `${base}/v1/chat/completions`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            max_tokens: request.maxOutputUnits,
            messages: request.messages.map((message) => ({ role: message.role, content: message.text })),
          }),
        },
        request.timeoutMs,
        fetchImpl,
      );
      if ("failure" in response) return { ok: false, ...response.failure };

      const body = await readOutcomeText(response);
      if (!response.ok) return httpFailure(response, classifyStatus(response.status, body));

      const completion = asRecord(parseJson(body));
      const choice = asRecord(Array.isArray(completion?.["choices"]) ? completion["choices"][0] : undefined);
      const message = asRecord(choice?.["message"]);
      const text = message?.["content"];
      if (typeof text !== "string" || text.length === 0) {
        // The provider answered and generated: that is billed work with nothing usable in it.
        return { ok: false, kind: "invalid_output", possiblyBilled: true };
      }
      const usage = usageOf(completion?.["usage"]);
      return {
        ok: true,
        text,
        model,
        finishReason: openAiFinishReason(choice?.["finish_reason"]),
        ...(usage === undefined ? {} : { usage }),
      };
    },
    async health() {
      // F37 probe shape (T-314): GET `{tunnelBase}/health` with the same Access headers as complete.
      // Non-2xx (including 401/403) is offline — auth failure must not look like a healthy box.
      const headers = headersOf();
      if (headers === undefined) return false;
      return answersProbe({ url: `${base}/health`, headers }, fetchImpl);
    },
  };
}

export interface WorkersAiAdapterOptions {
  endpoint: ProviderEndpoint;
  accountId: string;
  /** Workers AI REST token from the deployment's secrets; absent means "do not send anything". */
  apiToken: () => string | undefined;
  fetchImpl?: FetchImpl;
}

export function createWorkersAiAdapter(options: WorkersAiAdapterOptions): ProviderAdapter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const runUrl = (model: string) =>
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/ai/run/${encodeURIComponent(model)}`;

  return {
    providerKey: options.endpoint.providerKey,
    async complete(request) {
      // Read the binding when the call is made, not when the adapter is built. Workers resolves secret
      // bindings per request, so a factory-time read is wrong in both directions: a rotated token is
      // never seen, and an adapter built at a cold start that raced the binding would answer
      // `provider_denied` for the whole life of the isolate. The local box already reads its Access
      // headers per call for the same reason.
      const token = options.apiToken();
      if (token === undefined || token.length === 0) {
        return { ok: false, kind: "provider_denied", possiblyBilled: false };
      }
      const model = modelOf(request);
      if (model === undefined) return { ok: false, kind: "invalid_request", possiblyBilled: false };
      const response = await post(
        runUrl(model),
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            model,
            messages: request.messages.map((message) => ({ role: message.role, content: message.text })),
            max_tokens: request.maxOutputUnits,
          }),
        },
        request.timeoutMs,
        fetchImpl,
      );
      if ("failure" in response) return { ok: false, ...response.failure };

      const body = await readOutcomeText(response);
      if (!response.ok) return httpFailure(response, classifyStatus(response.status, body));

      const envelope = asRecord(parseJson(body));
      if (envelope === undefined) return { ok: false, kind: "invalid_output", possiblyBilled: true };
      if (envelope["success"] !== true) {
        return { ok: false, ...classifyStatus(200, JSON.stringify(envelope["errors"] ?? "")) };
      }
      const result = asRecord(envelope["result"]);
      const text = result?.["response"];
      if (typeof text !== "string" || text.length === 0) {
        return { ok: false, kind: "invalid_output", possiblyBilled: true };
      }
      const usage = usageOf(result?.["usage"]);
      return {
        ok: true,
        text,
        model,
        // Issue #87: no finish field in this envelope is verified until a recorded staging response
        // for the pinned model is committed as a fixture (#396). Until then the answer never claims
        // completeness; the gateway decides from usage against the cap.
        finishReason: "unknown",
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}

export interface WorkersAiEmbeddingAdapterOptions {
  accountId: string;
  /** Read per call, as in `createWorkersAiAdapter`; absent means "do not send anything". */
  apiToken: () => string | undefined;
  /** The one model this deployment embeds with; the gateway compares it with the index's pin. */
  route: EmbeddingAdapter["route"];
  fetchImpl?: FetchImpl;
}

/** `count` finite, non-zero vectors of exactly `dimensions` values, or undefined. */
function vectorsOf(reported: unknown, count: number, dimensions: number): number[][] | undefined {
  if (!Array.isArray(reported) || reported.length !== count) return undefined;
  const usable = reported.every(
    (vector) =>
      Array.isArray(vector) &&
      vector.length === dimensions &&
      vector.every((value) => typeof value === "number" && Number.isFinite(value)) &&
      vector.some((value) => value !== 0),
  );
  return usable ? (reported as number[][]) : undefined;
}

/**
 * Workers AI text embeddings: `{ text: [...] }` in, `result.data` out, one vector per text. The
 * documented reply does not name the model, so the pin is held by the model in the URL and by the
 * vector length. The documented path keeps the model's slashes literal, so only its segments are
 * encoded. Not yet proven against a recorded staging reply (#396).
 */
export function createWorkersAiEmbeddingAdapter(options: WorkersAiEmbeddingAdapterOptions): EmbeddingAdapter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { route } = options;
  const model = route.model.split("/").map((part) => encodeURIComponent(part).replace(/^%40/, "@")).join("/");
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/ai/run/${model}`;

  return {
    route,
    async embed({ texts, timeoutMs }) {
      const token = options.apiToken();
      if (token === undefined || token.length === 0) return { ok: false, kind: "provider_denied", possiblyBilled: false };
      const response = await post(
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ text: texts }),
        },
        timeoutMs,
        fetchImpl,
      );
      if ("failure" in response) return { ok: false, ...response.failure };

      if (!response.ok) {
        const { kind, possiblyBilled } = classifyStatus(response.status, await readOutcomeText(response));
        if (response.status === 404) return { ok: false, kind: "route_not_found", possiblyBilled };
        const refusedKey = response.status === 401 || response.status === 403;
        return { ok: false, kind: kind === "provider_denied" && !refusedKey ? "request_rejected" : kind, possiblyBilled };
      }
      let body: string;
      try {
        body = await response.text();
      } catch (error) {
        // The timeout covers the body too: a slow reply may be this document's, a cut socket is not.
        // Either way the provider had answered 200, so the work may be billed.
        return { ok: false, kind: classifyThrown(error).kind, possiblyBilled: true };
      }
      if (body.length === 0) return { ok: false, kind: "empty_reply", possiblyBilled: true };
      const envelope = asRecord(parseJson(body));
      const vectors =
        envelope?.["success"] === true
          ? vectorsOf(asRecord(envelope["result"])?.["data"], texts.length, route.dimensions)
          : undefined;
      return vectors === undefined ? { ok: false, kind: "invalid_output", possiblyBilled: true } : { ok: true, vectors };
    },
  };
}

/**
 * T-115f: the Claude adapter, the provider `verify` starts at in M1 (plan §12.4 per-task chains,
 * issue #9). Plain `fetch` against the Messages shape like every other adapter here: no SDK is
 * installed, so the dependency count stays zero (AGENTS.md §6) and the import-boundary guard in
 * `provider-boundary.test.ts` stays the rule it claims to be.
 *
 * Three things this adapter never does:
 *
 * * **decide clearance.** The route already dropped any provider not cleared for this data class,
 *   and `request.dataClass` is informational here — branching on it would be a second, divergent
 *   copy of the matrix (§12.4, and this slice does not relax it).
 * * **substitute a model.** `request.model` is what the route chose — for a `verify` call the
 *   *evaluated verifier model*, deliberately not this endpoint's composing model. #76 was exactly
 *   an adapter ignoring that and using its own default, so the value goes on the wire verbatim and a
 *   request naming no model sends nothing.
 * * **repeat the provider's error body.** An Anthropic error carries a `message` that can name a key,
 *   an internal host or a fragment of the prompt. It is read only to classify, and stops here.
 *
 * It also registers **no `health()`**: a probe against a billed Messages endpoint spends the same
 * quota an answer needs. The scheduled check asks each provider a free question instead
 * (`provider-probes.ts`, #1036), in the extraction Worker and not in the chain. `workers_ai` is
 * registered without one for the same reason — a provider with no probe is unprobed, not dead.
 */
const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_BASE_URL = "https://api.anthropic.com";

export interface ClaudeAdapterOptions {
  endpoint: ProviderEndpoint;
  /**
   * Defaults to the platform API. The override exists for the loopback harness (COORDINATION.md §6a)
   * and for a reviewed proxy — like the local box's tunnel base, it is deployment configuration and
   * is never taken from a request.
   */
  baseUrl?: string;
  /**
   * The Anthropic API key, read from the Worker's secret binding **when the call is made**, exactly
   * like the Workers AI token above: secret bindings are per-request, so a construction-time read
   * never sees a rotation and freezes a cold-start race into `provider_denied` for the life of the
   * isolate. It is never stored in the repository, never logged and never returned (T-004 §20.8 sets
   * it with `wrangler secret`; agents never handle the real value).
   */
  apiKey: () => string | undefined;
  fetchImpl?: FetchImpl;
}

/** The `error.details.error_code` of a 429 for the organization's monthly spend cap (#533). */
const SPEND_CAP_ERROR_CODE = "enforced_spend_limit_reached";

/**
 * The openings of the 400s Anthropic documents as being about the account, not the request (#636;
 * "Rate limits" page, read 2026-12-23). Matched only at the start of the message, so text quoted from
 * a request cannot match. If the wording changes, the 400 is `invalid_request` again.
 */
const SPEND_LIMIT_MESSAGES = [
  "You have reached your specified API usage limits",
  "You have reached your specified workspace API usage limits",
];
const RETENTION_REQUIRED_MESSAGE =
  "In order to access this model, your organization or workspace must have data retention enabled";

/**
 * Anthropic's own error discriminator beats a bare status where they disagree: a 400 can mean our
 * request was malformed, our prompt was over the window, or the account cannot be served, and those
 * three need three different answers. An unrecognised type falls back to the shared status rule.
 * `observedMessage` is untrusted provider output: classify, never return.
 */
function claudeFailure(
  status: number,
  errorType: string | undefined,
  errorCode: unknown,
  observedMessage: string,
): Pick<FailedOutcome, "kind" | "possiblyBilled" | "quotaHoldMs"> {
  const spendLimitReached =
    (status === 429 && errorCode === SPEND_CAP_ERROR_CODE) ||
    (status === 400 &&
      errorType === "invalid_request_error" &&
      SPEND_LIMIT_MESSAGES.some((opening) => observedMessage.startsWith(opening)));
  if (spendLimitReached) return { kind: "rate_limited", possiblyBilled: false, quotaHoldMs: MAX_QUOTA_HOLD_MS };
  if (
    status === 400 &&
    errorType === "invalid_request_error" &&
    observedMessage.startsWith(RETENTION_REQUIRED_MESSAGE)
  ) {
    return { kind: "provider_denied", possiblyBilled: false };
  }
  if (errorType === "rate_limit_error" || status === 429) return { kind: "rate_limited", possiblyBilled: false };
  if (errorType === "overloaded_error" || status >= 500) return { kind: "server_error", possiblyBilled: true };
  if (errorType === "authentication_error" || errorType === "permission_error" || status === 401 || status === 403) {
    return { kind: "provider_denied", possiblyBilled: false };
  }
  // A body the provider refused because it is too big is a payload fact, not a wiring bug: the chain
  // advances, and nothing was generated.
  if (errorType === "request_too_large" || status === 413) return { kind: "context_overflow", possiblyBilled: false };
  // A 400/404 saying *this request* is wrong, or naming a model that does not exist, is our wiring:
  // `invalid_request` stops the walk instead of handing the same broken body to the next provider and
  // then opening a circuit for a provider that is perfectly healthy (§12.4 chain rule (b)).
  if (errorType === "invalid_request_error" || errorType === "not_found_error" || status === 404) {
    if (CONTEXT_OVERFLOW_MARKERS.some((marker) => observedMessage.toLowerCase().includes(marker))) {
      return { kind: "context_overflow", possiblyBilled: false };
    }
    return { kind: "invalid_request", possiblyBilled: false };
  }
  return classifyStatus(status, observedMessage);
}

export function createClaudeAdapter(options: ClaudeAdapterOptions): ProviderAdapter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const base = (options.baseUrl ?? ANTHROPIC_BASE_URL).replace(/\/+$/, "");

  return {
    providerKey: options.endpoint.providerKey,
    async complete(request) {
      const apiKey = options.apiKey();
      if (apiKey === undefined || apiKey.length === 0) {
        // Fail closed before the socket: no key means no request, so no prompt leaves the process and
        // nothing is billable. The gateway reports the call as unavailable, never as a crash.
        return { ok: false, kind: "provider_denied", possiblyBilled: false };
      }
      const model = modelOf(request);
      if (model === undefined) return { ok: false, kind: "invalid_request", possiblyBilled: false };

      const systemTurns = request.messages.filter((message) => message.role === "system");
      const turns = request.messages.filter((message) => message.role !== "system");
      if (turns.length === 0) {
        // The Messages API needs at least one user or assistant turn. Sending an impossible shape would
        // land in the audit trail as a provider rejection; this is a request this gateway built wrong.
        return { ok: false, kind: "invalid_request", possiblyBilled: false };
      }

      const response = await post(
        `${base}/v1/messages`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            // Anthropic's scheme is a header, not a Bearer credential: an `authorization` value here
            // would be a different provider's habit and would silently stop authenticating.
            "x-api-key": apiKey,
            "anthropic-version": ANTHROPIC_VERSION,
          },
          body: JSON.stringify({
            model,
            // `max_tokens` is required by this API, and `maxOutputUnits` is the cap the stage asked
            // for — the same value the reservation was sized against (§12.3).
            max_tokens: request.maxOutputUnits,
            ...(systemTurns.length > 0 ? { system: systemTurns.map((message) => message.text).join("\n\n") } : {}),
            messages: turns.map((message) => ({ role: message.role, content: message.text })),
          }),
        },
        request.timeoutMs,
        fetchImpl,
      );
      if ("failure" in response) return { ok: false, ...response.failure };

      const body = await readOutcomeText(response);
      if (!response.ok) {
        const envelope = asRecord(parseJson(body));
        const error = asRecord(envelope?.["error"]);
        const errorType = typeof error?.["type"] === "string" ? (error["type"] as string) : undefined;
        const message = typeof error?.["message"] === "string" ? (error["message"] as string) : body;
        const errorCode = asRecord(error?.["details"])?.["error_code"];
        return httpFailure(response, claudeFailure(response.status, errorType, errorCode, message));
      }

      const completion = asRecord(parseJson(body));
      const blocks = Array.isArray(completion?.["content"]) ? completion["content"] : [];
      // A response can be several blocks; only `text` blocks are answer content, and a refusal to
      // produce any is unusable work, not an empty answer.
      const text = blocks
        .map((block) => {
          const record = asRecord(block);
          return record?.["type"] === "text" && typeof record["text"] === "string" ? record["text"] : "";
        })
        .join("");
      if (text.length === 0) return { ok: false, kind: "invalid_output", possiblyBilled: true };

      const usage = usageOf(completion?.["usage"]);
      return {
        ok: true,
        text,
        model,
        // A truncated text is a partial answer: call.ts treats `length` as a failed attempt and keeps
        // the liability.
        finishReason: claudeFinishReason(completion?.["stop_reason"]),
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}

/**
 * T-314 PR-1: DeepSeek and OpenRouter (plan §12.4 rows 4–5). Both speak the same OpenAI-compatible
 * chat shape the local box already uses; each is a separate factory so the secret binding, base URL
 * and (for OpenRouter) the pinned-model allow-list stay per-provider configuration. Clearance is
 * still decided upstream — these adapters never branch on `dataClass`, and the platform default
 * matrix keeps them at `public` only.
 *
 * No SDK: plain `fetch`, Bearer auth, error bodies classified and dropped. OpenRouter additionally
 * refuses a model outside the pinned allow-list *before* the request leaves the process, so an
 * upstream the platform never evaluated cannot be reached by a mis-set endpoint row.
 */
const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Synthetic placeholder ids matching the M1 endpoint fixtures (`hosted-epsilon`) until the owner
 * supplies evaluated upstream model ids in `model_providers` (issue #9). Deployment configuration
 * may pass a wider list via `allowedModels`; this constant is the platform default pin set.
 */
export const OPENROUTER_PINNED_MODELS: readonly string[] = ["hosted-epsilon"];

export interface DeepSeekAdapterOptions {
  endpoint: ProviderEndpoint;
  /** Defaults to DeepSeek's public API. Override is for the loopback harness (COORDINATION.md §6a). */
  baseUrl?: string;
  /** Read from the Worker secret binding at call time — same per-request rule as Workers AI / Claude. */
  apiKey: () => string | undefined;
  fetchImpl?: FetchImpl;
}

export interface OpenRouterAdapterOptions {
  endpoint: ProviderEndpoint;
  /** Defaults to OpenRouter's `/api/v1` root. Override is for the loopback harness. */
  baseUrl?: string;
  apiKey: () => string | undefined;
  /**
   * Upstream model ids this deployment is allowed to call. A request naming anything else is
   * `invalid_request` with nothing sent (plan §12.4: "pin allowed upstream models").
   */
  allowedModels?: readonly string[];
  fetchImpl?: FetchImpl;
}

async function completeOpenAiCompatibleChat(options: {
  baseUrl: string;
  apiKey: string;
  request: AdapterCallRequest;
  model: string;
  fetchImpl: FetchImpl;
  /** Extra headers (OpenRouter optionally carries a referer); never a second auth scheme. */
  extraHeaders?: Record<string, string>;
}): Promise<AdapterCallOutcome> {
  const base = options.baseUrl.replace(/\/+$/, "");
  const response = await post(
    `${base}/chat/completions`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
        ...options.extraHeaders,
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: options.request.maxOutputUnits,
        messages: options.request.messages.map((message) => ({
          role: message.role,
          content: message.text,
        })),
      }),
    },
    options.request.timeoutMs,
    options.fetchImpl,
  );
  if ("failure" in response) return { ok: false, ...response.failure };

  const body = await readOutcomeText(response);
  if (!response.ok) {
    return httpFailure(response, classifyStatus(response.status, body));
  }

  const completion = asRecord(parseJson(body));
  const choice = asRecord(Array.isArray(completion?.["choices"]) ? completion["choices"][0] : undefined);
  const message = asRecord(choice?.["message"]);
  const text = message?.["content"];
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, kind: "invalid_output", possiblyBilled: true };
  }
  const usage = usageOf(completion?.["usage"]);
  return {
    ok: true,
    text,
    model: options.model,
    finishReason: openAiFinishReason(choice?.["finish_reason"]),
    ...(usage === undefined ? {} : { usage }),
  };
}

export function createDeepSeekAdapter(options: DeepSeekAdapterOptions): ProviderAdapter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEEPSEEK_BASE_URL;

  return {
    providerKey: options.endpoint.providerKey,
    async complete(request) {
      const apiKey = options.apiKey();
      if (apiKey === undefined || apiKey.length === 0) {
        return { ok: false, kind: "provider_denied", possiblyBilled: false };
      }
      const model = modelOf(request);
      if (model === undefined) return { ok: false, kind: "invalid_request", possiblyBilled: false };
      return completeOpenAiCompatibleChat({ baseUrl, apiKey, request, model, fetchImpl });
    },
  };
}

export function createOpenRouterAdapter(options: OpenRouterAdapterOptions): ProviderAdapter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? OPENROUTER_BASE_URL;
  const allowed = new Set(options.allowedModels ?? OPENROUTER_PINNED_MODELS);

  return {
    providerKey: options.endpoint.providerKey,
    async complete(request) {
      const apiKey = options.apiKey();
      if (apiKey === undefined || apiKey.length === 0) {
        return { ok: false, kind: "provider_denied", possiblyBilled: false };
      }
      const model = modelOf(request);
      if (model === undefined) return { ok: false, kind: "invalid_request", possiblyBilled: false };
      // Pin check before the socket: an allow-list miss is our wiring, not an upstream 404 that
      // would look like a provider outage and open a circuit (§12.4 chain rule (b)).
      if (!allowed.has(model)) {
        return { ok: false, kind: "invalid_request", possiblyBilled: false };
      }
      return completeOpenAiCompatibleChat({ baseUrl, apiKey, request, model, fetchImpl });
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}
