import type { ProviderKey } from "@/contracts/keys";
import type { EmbeddingIndex } from "@/contracts/provider-route";
import {
  planEmbeddings,
  type ChunkToEmbed,
  type EmbeddingRoute,
} from "@/platform/retrieval/embeddings";

import { createWorkersAiEmbeddingAdapter, type FetchImpl, type ProviderFailureKind } from "./adapters";
import type { ConfigDbBinding } from "./health-config-db";
import { createProviderSwitchReader, type ProviderSwitchReader } from "./provider-switch";

/**
 * Pinned embeddings for the index stage (plan §12.4, TOI-ADR-13, ADR-0007; #552, ruled by the owner on
 * 2026-12-18). This is separate from `callModelGateway` on purpose: that function walks a chain, and
 * vectors from different models are incomparable, so an embedding call has one route and no fallback.
 *
 * Everything that can refuse does so before any text leaves: the chunk's class, the index's clearance,
 * the pin (provider, model, dimensions, metric), then the provider kill switch (#297 D-14).
 *
 * All or nothing: a version with some cleared chunks missing a vector may not be written (§7.2 step 8),
 * so one failed batch gives `route_unavailable` and no vectors. The caller must not read that as
 * permission to write the version lexical-only.
 */

export interface EmbeddingAdapter {
  /** What this deployment serves; compared with the index's pin before every call. */
  readonly route: EmbeddingRoute;
  /** One vector per text, in order. Never throws, and never returns the provider's own words. */
  embed(request: { texts: readonly string[]; timeoutMs: number }): Promise<EmbeddingAdapterOutcome>;
}

export type EmbeddingAdapterOutcome =
  | { ok: true; vectors: readonly (readonly number[])[] }
  | { ok: false; kind: EmbeddingFailureKind };

/**
 * `request_rejected`: a 4xx about the request itself (400, 413, 422 …), which `classifyStatus` files
 * under `provider_denied` with 401 and 403. The chained gateway advances for either; here they differ,
 * because a refused key stops every document and a refused request may be one document's.
 *
 * `route_not_found`: a 404. The URL names only our account and the pinned model, so no document can
 * cause it.
 *
 * `empty_reply`: a complete 200 with no body. Worth another try, and not an outage if it repeats.
 */
export type EmbeddingFailureKind =
  | ProviderFailureKind
  | "request_rejected"
  | "route_not_found"
  | "empty_reply";

export interface PinnedEmbedDeps {
  adapters: ReadonlyMap<ProviderKey, EmbeddingAdapter>;
  providerSwitches: ProviderSwitchReader;
  sleep?: (ms: number) => Promise<void>;
}

export type EmbedUnavailableReason =
  | "no_adapter"
  | "index_route_mismatch"
  | "index_not_active"
  | "provider_switch_unreadable"
  | "switched_off"
  | EmbeddingFailureKind;

/**
 * Whose failure it is, so the caller knows what may be retried without limit (#552):
 * - `route`: an outage. Every document meets it, and waiting is the answer.
 * - `index`: one organisation's index row does not match this deployment.
 * - `document`: may repeat for this document alone, so its retries must be bounded.
 */
export type EmbedFailureScope = "route" | "index" | "document";

export const EMBED_FAILURE_SCOPE: Readonly<Record<EmbedUnavailableReason, EmbedFailureScope>> = {
  switched_off: "route",
  provider_switch_unreadable: "route",
  connection: "route",
  rate_limited: "route",
  server_error: "route",
  provider_denied: "route",
  route_not_found: "route",
  no_adapter: "index",
  index_route_mismatch: "index",
  index_not_active: "index",
  timeout: "document",
  request_rejected: "document",
  invalid_output: "document",
  empty_reply: "document",
  context_overflow: "document",
  possibly_truncated: "document",
  invalid_request: "document",
};

export type PinnedEmbedResult =
  /** `lexicalOnly`: chunk ids the index is not cleared for; they were not sent. */
  | { outcome: "embedded"; vectors: ReadonlyMap<string, readonly number[]>; lexicalOnly: readonly string[] }
  /** The index is cleared for none of the chunks, so a write without vectors is legitimate. */
  | { outcome: "lexical_only"; lexicalOnly: readonly string[] }
  /** The document itself cannot be embedded: another attempt gives the same answer. */
  | { outcome: "refused"; reason: "class_not_ingestible_in_m1" | "input_too_long" }
  | { outcome: "route_unavailable"; reason: EmbedUnavailableReason };

/** Per request. The provider documents no limit on texts, only a 60,000-token context window. */
export const MAX_BATCH_TEXTS = 50;
export const MAX_BATCH_CHARACTERS = 50_000;
export const MAX_BATCH_TRIES = 3;
const REQUEST_TIMEOUT_MS = 30_000;
/** Whole document. Well inside the worker's 300-second lease. */
const DEFAULT_DEADLINE_MS = 120_000;
const RETRY_DELAYS_MS = [500, 2_000];
const SWITCH_TIMEOUT_MS = 10_000;

const RETRYABLE: ReadonlySet<EmbeddingFailureKind> = new Set([
  "connection",
  "timeout",
  "rate_limited",
  "server_error",
  "empty_reply",
]);

function toBatches(chunks: readonly ChunkToEmbed[]): ChunkToEmbed[][] {
  const batches: ChunkToEmbed[][] = [];
  let current: ChunkToEmbed[] = [];
  let characters = 0;
  for (const chunk of chunks) {
    const full = current.length >= MAX_BATCH_TEXTS || characters + chunk.text.length > MAX_BATCH_CHARACTERS;
    if (full && current.length > 0) {
      batches.push(current);
      current = [];
      characters = 0;
    }
    current.push(chunk);
    characters += chunk.text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** The provider's switch, or null when it cannot be read before the deadline. */
async function readSwitch(
  reader: ProviderSwitchReader,
  providerKey: ProviderKey,
  timeoutMs: number,
): Promise<"on" | "off" | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const states = await Promise.race([reader.states([providerKey]), expired]);
    return states?.get(providerKey) ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function embedPinned(
  input: { index: EmbeddingIndex; chunks: readonly ChunkToEmbed[]; deadlineMs?: number },
  deps: PinnedEmbedDeps,
): Promise<PinnedEmbedResult> {
  const { index, chunks } = input;
  const deadlineAt = Date.now() + (input.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const unavailable = (reason: EmbedUnavailableReason): PinnedEmbedResult => ({
    outcome: "route_unavailable",
    reason,
  });

  // Class first, judged against the pin itself: a document this index is not cleared for is
  // legitimately lexical-only whatever state the route is in.
  const byClass = planEmbeddings({ index: { ...index, status: "active" }, route: index, chunks });
  if (byClass.some((d) => d.kind === "refused" && !d.lexicalOnly)) {
    return { outcome: "refused", reason: "class_not_ingestible_in_m1" };
  }
  const lexicalOnly = byClass.filter((d) => d.kind === "refused").map((d) => d.chunkId);
  if (lexicalOnly.length === chunks.length) return { outcome: "lexical_only", lexicalOnly };

  const adapter = deps.adapters.get(index.providerKey);
  if (adapter === undefined) return unavailable("no_adapter");
  const plan = planEmbeddings({ index, route: adapter.route, chunks });
  for (const decision of plan) {
    if (decision.kind !== "refused") continue;
    if (decision.reason === "index_route_mismatch" || decision.reason === "index_not_active") {
      return unavailable(decision.reason);
    }
  }

  const vectors = new Map<string, readonly number[]>();
  const pending = toBatches(chunks.filter((_, position) => plan[position]?.kind === "embed"));
  let sent = false;
  for (let batch = pending.shift(); batch !== undefined; batch = pending.shift()) {
    // Read for every batch, so switching off stops a long document part-way (#297 D-14).
    const switchMs = deadlineAt - Date.now();
    const state = await readSwitch(deps.providerSwitches, index.providerKey, Math.min(SWITCH_TIMEOUT_MS, switchMs));
    if (state === null) {
      // Out of time after earlier batches is a slow document, not a fault of the switch.
      return unavailable(sent && Date.now() >= deadlineAt ? "timeout" : "provider_switch_unreadable");
    }
    if (state === "off") return unavailable("switched_off");

    const texts = batch.map((chunk) => chunk.text);
    for (let attempt = 1; ; attempt += 1) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) return unavailable("timeout");
      sent = true;
      const reply = await adapter.embed({ texts, timeoutMs: Math.min(REQUEST_TIMEOUT_MS, remainingMs) });
      if (reply.ok) {
        batch.forEach((chunk, position) => vectors.set(chunk.chunkId, reply.vectors[position] as readonly number[]));
        break;
      }
      if (reply.kind === "context_overflow") {
        if (batch.length === 1) return { outcome: "refused", reason: "input_too_long" };
        // Too long together says nothing about each text alone. Halving ends at single texts.
        const half = Math.ceil(batch.length / 2);
        pending.unshift(batch.slice(0, half), batch.slice(half));
        break;
      }
      if (!RETRYABLE.has(reply.kind) || attempt >= MAX_BATCH_TRIES) return unavailable(reply.kind);
      await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
    }
  }
  return { outcome: "embedded", vectors, lexicalOnly };
}

/** The M1 pin (ADR-0007). Another model is a new index row, a re-embed and a change here (TOI-ADR-13). */
const M1_EMBEDDING_ROUTE: EmbeddingRoute = {
  providerKey: "workers_ai",
  model: "@cf/baai/bge-m3",
  dimensions: 1024,
  metric: "cosine",
};

/** Names only; the owner sets the values (T-004 §20.8). */
export interface EmbeddingEnv {
  CONFIG_DB?: ConfigDbBinding | null | undefined;
  TOI_WORKERS_AI_ACCOUNT_ID?: string | undefined;
  TOI_WORKERS_AI_TOKEN?: string | undefined;
}

export interface PinnedEmbedder {
  embed(input: { index: EmbeddingIndex; chunks: readonly ChunkToEmbed[] }): Promise<PinnedEmbedResult>;
  /**
   * Whether the kill switch lets the deployed provider run. For asking before a job is leased, so a
   * switched-off provider leaves the queue alone. `embed` still reads it again.
   */
  routeOpen(): Promise<boolean>;
}

/** Null when any binding is missing: the caller then leases nothing and the jobs wait. */
export function createProductionPinnedEmbedder(
  env: EmbeddingEnv,
  overrides: { providerSwitches?: ProviderSwitchReader; fetchImpl?: FetchImpl } = {},
): PinnedEmbedder | null {
  const accountId = env.TOI_WORKERS_AI_ACCOUNT_ID;
  if (!env.CONFIG_DB || !accountId || !env.TOI_WORKERS_AI_TOKEN) return null;
  const providerSwitches = overrides.providerSwitches ?? createProviderSwitchReader({ binding: env.CONFIG_DB });
  const adapter = createWorkersAiEmbeddingAdapter({
    accountId,
    apiToken: () => env.TOI_WORKERS_AI_TOKEN,
    route: M1_EMBEDDING_ROUTE,
    ...(overrides.fetchImpl === undefined ? {} : { fetchImpl: overrides.fetchImpl }),
  });
  const deps: PinnedEmbedDeps = {
    adapters: new Map([[adapter.route.providerKey, adapter]]),
    providerSwitches,
  };
  return {
    embed: (input) => embedPinned(input, deps),
    routeOpen: async () =>
      (await readSwitch(providerSwitches, adapter.route.providerKey, SWITCH_TIMEOUT_MS)) === "on",
  };
}
