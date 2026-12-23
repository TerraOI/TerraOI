import type { ProviderKey } from "@/contracts/keys";
import type { EmbeddingIndex } from "@/contracts/provider-route";
import { createBudgetLedgerExecFromSql, type BudgetGatewayEnv } from "@/platform/budgets/ledger-sql";
import { isBudgetRefusal, type BudgetLedgerExec } from "@/platform/budgets/meter";
import {
  planEmbeddings,
  type ChunkToEmbed,
  type EmbeddingRefusalReason,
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
 *
 * Every provider request, retries and split batches included, is reserved in the tenant's budget before
 * it is sent and closed after it (plan §12.3; #703). No reservation, no request. All batches are
 * reserved before the first is sent, so a document that does not fit the budget costs nothing.
 *
 * A failed call says whether it left anything booked, so the worker can cap the tries that cost
 * something (#703 E2). One try books at most `MAX_BATCH_TRIES` requests of each batch.
 */

export interface EmbeddingAdapter {
  /** What this deployment serves; compared with the index's pin before every call. */
  readonly route: EmbeddingRoute;
  /** One vector per text, in order. Never throws, and never returns the provider's own words. */
  embed(request: { texts: readonly string[]; timeoutMs: number }): Promise<EmbeddingAdapterOutcome>;
}

export type EmbeddingAdapterOutcome =
  | { ok: true; vectors: readonly (readonly number[])[] }
  /** `possiblyBilled`: the provider may have done the work, so its reservation is kept (§12.3). */
  | { ok: false; kind: EmbeddingFailureKind; possiblyBilled: boolean };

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
  ledger: BudgetLedgerExec;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The leased job a call is charged to. All three come from the leased row, never from a message (plan
 * §13). The fence is part of every attempt id, because a job is leased again after a release.
 */
export interface EmbedJob {
  organisationId: string;
  jobId: string;
  fence: number;
}

export type EmbedUnavailableReason =
  /** The ledger said no for this organisation: a ceiling, the run cap, no account, or not active. */
  | "budget_refused"
  /** The ledger could not be asked, so nothing may be sent. */
  | "budget_unavailable"
  | "no_adapter"
  | "index_route_mismatch"
  | "index_not_active"
  | "provider_switch_unreadable"
  | "switched_off"
  | EmbeddingFailureKind;

/**
 * Whose failure it is, so the caller knows what may be retried without limit (#552):
 * - `route`: an outage. Every document meets it, and waiting is the answer.
 * - `tenant`: one organisation may not spend now. Its jobs wait; the others' go on.
 * - `index`: one organisation's index row does not match this deployment.
 * - `document`: may repeat for this document alone, so its retries must be bounded.
 */
export type EmbedFailureScope = "route" | "tenant" | "index" | "document";

export const EMBED_FAILURE_SCOPE: Readonly<Record<EmbedUnavailableReason, EmbedFailureScope>> = {
  switched_off: "route",
  provider_switch_unreadable: "route",
  connection: "route",
  rate_limited: "route",
  server_error: "route",
  provider_denied: "route",
  route_not_found: "route",
  budget_unavailable: "route",
  budget_refused: "tenant",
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
  | {
      outcome: "lexical_only";
      reason: Extract<EmbeddingRefusalReason, "class_not_cleared_for_index">;
      lexicalOnly: readonly string[];
    }
  /** The document itself cannot be embedded: another attempt gives the same answer. */
  | { outcome: "refused"; reason: "class_not_ingestible_in_m1" | "input_too_long" }
  /**
   * `booked`: some reservation of this call was not confirmed as released, so the organisation's
   * budget may carry spend for it. The worker counts such a try against the job's attempts.
   */
  | { outcome: "route_unavailable"; reason: EmbedUnavailableReason; booked: boolean };

/** Per request. The provider documents no limit on texts, only a 60,000-token context window. */
export const MAX_BATCH_TEXTS = 50;
export const MAX_BATCH_CHARACTERS = 50_000;
export const MAX_BATCH_TRIES = 3;
const REQUEST_TIMEOUT_MS = 30_000;
/** Whole document. Well inside the worker's 300-second lease. */
const DEFAULT_DEADLINE_MS = 120_000;
const RETRY_DELAYS_MS = [500, 2_000];
const SWITCH_TIMEOUT_MS = 10_000;
const LEDGER_TIMEOUT_MS = 10_000;
/** For giving back what was not sent. With the deadline and one last close, still inside the lease. */
const RELEASE_ALL_MS = 60_000;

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

/**
 * Units for a batch, on the high side because no usage is reported to correct it: four letters or
 * spaces a unit, as in the gateway's estimate, but one unit for each digit, symbol or character outside
 * ASCII, which that rule would count too low. Plus a tenth.
 */
function estimateUnits(texts: readonly string[]): number {
  let letters = 0;
  let other = 0;
  for (const text of texts) {
    for (const character of text) {
      if (/[A-Za-z\s]/.test(character)) letters += 1;
      else other += 1;
    }
  }
  return Math.max(1, Math.ceil((letters / 4 + other) * 1.1));
}

/** `work`, or a rejection once `timeoutMs` has passed. A later result of `work` is ignored. */
async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

type Outcome = "settled" | "released" | "ambiguous";
/**
 * Never throws: what the ledger does not confirm stays booked in full. Answers whether anything is
 * left booked: true unless the ledger confirmed a release.
 */
type Reservation = { close(outcome: Outcome): Promise<boolean> };

/** Reserves one request, or says why it may not be sent. */
async function reserveRequest(
  ledger: BudgetLedgerExec,
  request: { job: EmbedJob; providerKey: ProviderKey; texts: readonly string[]; attemptId: string },
  timeoutMs: number,
): Promise<Reservation | "budget_refused" | "budget_unavailable"> {
  const { job, attemptId } = request;
  const reconcile = (reservationId: string, outcome: Outcome) =>
    // The provider reports no usage here, so a settled request keeps its whole reservation.
    ledger.reconcile({ organisationId: job.organisationId, attemptId, reservationId, outcome, usedUnits: null });

  let expired = false;
  const asked = ledger.reserve({
    organisationId: job.organisationId,
    runId: job.jobId,
    attemptId,
    userId: null,
    task: "ingest",
    providerKey: request.providerKey,
    maxInputUnits: estimateUnits(request.texts),
    maxOutputUnits: 0,
  });
  // Best effort for an answer that comes too late: nothing was sent for it. If the Worker ends first,
  // the ledger settles the row as stale (#605).
  asked.then((id) => (expired ? reconcile(id, "released") : undefined)).catch(() => undefined);

  let reservationId: string;
  try {
    reservationId = await within(asked, timeoutMs);
  } catch (error) {
    expired = true;
    return isBudgetRefusal(error) ? "budget_refused" : "budget_unavailable";
  }
  return {
    async close(outcome) {
      try {
        await within(reconcile(reservationId, outcome), LEDGER_TIMEOUT_MS);
        return outcome !== "released";
      } catch {
        // Still booked in full, so the spend is not lost. The error text can carry connection detail.
        console.error("embedding reservation left open", { step: "reconcile", outcome });
        return true;
      }
    },
  };
}

/**
 * Releases what was reserved and not sent. What a failing ledger does not confirm, it settles as stale
 * (#605), so the answer is whether anything is left booked.
 */
async function releaseUnsent(batches: readonly PendingBatch[]): Promise<boolean> {
  const stopAt = Date.now() + RELEASE_ALL_MS;
  let booked = false;
  for (const { reservation } of batches) {
    if (reservation === undefined) continue;
    if (Date.now() >= stopAt || (await reservation.close("released"))) booked = true;
  }
  return booked;
}

/** A batch waiting to be sent: its booked request, and the failure that made it be sent again. */
type PendingBatch = { chunks: ChunkToEmbed[]; reservation?: Reservation; failure?: EmbeddingFailureKind };

export async function embedPinned(
  input: { job: EmbedJob; index: EmbeddingIndex; chunks: readonly ChunkToEmbed[]; deadlineMs?: number },
  deps: PinnedEmbedDeps,
): Promise<PinnedEmbedResult> {
  const { job, index, chunks } = input;
  const deadlineAt = Date.now() + (input.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Whether any reservation of this call is left booked; set as each one is closed.
  let booked = false;
  const unavailable = (reason: EmbedUnavailableReason): PinnedEmbedResult => ({
    outcome: "route_unavailable",
    reason,
    booked,
  });

  // Class first, judged against the pin itself: a document this index is not cleared for is
  // legitimately lexical-only whatever state the route is in.
  const byClass = planEmbeddings({ index: { ...index, status: "active" }, route: index, chunks });
  if (byClass.some((d) => d.kind === "refused" && !d.lexicalOnly)) {
    return { outcome: "refused", reason: "class_not_ingestible_in_m1" };
  }
  const lexicalOnly = byClass.filter((d) => d.kind === "refused").map((d) => d.chunkId);
  if (lexicalOnly.length === chunks.length) {
    // The plan above is judged against the pin itself, so the class is the only reason it can give here.
    return { outcome: "lexical_only", reason: "class_not_cleared_for_index", lexicalOnly };
  }

  const adapter = deps.adapters.get(index.providerKey);
  if (adapter === undefined) return unavailable("no_adapter");
  const send = adapter.embed.bind(adapter);
  const plan = planEmbeddings({ index, route: adapter.route, chunks });
  for (const decision of plan) {
    if (decision.kind !== "refused") continue;
    if (decision.reason === "index_route_mismatch" || decision.reason === "index_not_active") {
      return unavailable(decision.reason);
    }
  }

  const pending: PendingBatch[] = toBatches(chunks.filter((_, position) => plan[position]?.kind === "embed")).map(
    (batch) => ({ chunks: batch }),
  );
  let result: PinnedEmbedResult;
  try {
    result = await sendAll();
  } finally {
    if (await releaseUnsent(pending)) booked = true;
  }
  return result.outcome === "route_unavailable" ? { ...result, booked } : result;

  async function sendAll(): Promise<PinnedEmbedResult> {
    const vectors = new Map<string, readonly number[]>();
    let requests = 0;
    let sent = false;
    const reserve = (batch: readonly ChunkToEmbed[]) => {
      requests += 1;
      return reserveRequest(
        deps.ledger,
        {
          job,
          providerKey: index.providerKey,
          texts: batch.map((chunk) => chunk.text),
          attemptId: `ingest:${job.jobId}:${job.fence}:${requests}`,
        },
        Math.min(LEDGER_TIMEOUT_MS, deadlineAt - Date.now()),
      );
    };

    for (let next = pending[0]; next !== undefined; next = pending[0]) {
      // Read for every batch, so switching off stops a long document part-way (#297 D-14).
      const switchMs = deadlineAt - Date.now();
      const state = await readSwitch(deps.providerSwitches, index.providerKey, Math.min(SWITCH_TIMEOUT_MS, switchMs));
      if (state === null) {
        // Out of time after earlier batches is a slow document, not a fault of the switch.
        return unavailable(sent && Date.now() >= deadlineAt ? "timeout" : "provider_switch_unreadable");
      }
      if (state === "off") return unavailable("switched_off");

      if (requests === 0) {
        for (const waiting of pending) {
          const reservation = await reserve(waiting.chunks);
          if (typeof reservation === "string") return unavailable(reservation);
          waiting.reservation = reservation;
        }
        // Nothing was sent, so the time went to the ledger and not to this document.
        if (Date.now() >= deadlineAt) return unavailable("budget_unavailable");
        // That can take seconds, so the switch is read again before the first request.
        continue;
      }

      const batch = next.chunks;
      const texts = batch.map((chunk) => chunk.text);
      for (let attempt = 1; ; attempt += 1) {
        if (Date.now() >= deadlineAt) return unavailable("timeout");
        if (next.reservation === undefined) {
          const reservation = await reserve(batch);
          if (typeof reservation === "string") {
            if (sent && Date.now() >= deadlineAt) return unavailable("timeout");
            // No budget for a retry or for half a batch ends the work here. The failure that led to it
            // decides whether an attempt is used, so paid requests are not repeated without limit.
            return unavailable(reservation === "budget_refused" ? (next.failure ?? reservation) : reservation);
          }
          next.reservation = reservation;
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) return unavailable("timeout");
        const { reservation } = next;
        next.reservation = undefined;
        sent = true;
        const reply = await send({ texts, timeoutMs: Math.min(REQUEST_TIMEOUT_MS, remainingMs) }).catch(
          (): EmbeddingAdapterOutcome => ({ ok: false, kind: "connection", possiblyBilled: true }),
        );
        if (await reservation.close(reply.ok ? "settled" : reply.possiblyBilled ? "ambiguous" : "released")) booked = true;
        if (reply.ok) {
          batch.forEach((chunk, position) => vectors.set(chunk.chunkId, reply.vectors[position] as readonly number[]));
          pending.shift();
          break;
        }
        if (reply.kind === "context_overflow") {
          if (batch.length === 1) return { outcome: "refused", reason: "input_too_long" };
          // Too long together says nothing about each text alone. Halving ends at single texts.
          const half = Math.ceil(batch.length / 2);
          const failure = reply.kind;
          pending.splice(0, 1, { chunks: batch.slice(0, half), failure }, { chunks: batch.slice(half), failure });
          break;
        }
        if (!RETRYABLE.has(reply.kind) || attempt >= MAX_BATCH_TRIES) return unavailable(reply.kind);
        next.failure = reply.kind;
        await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
      }
    }
    return { outcome: "embedded", vectors, lexicalOnly };
  }
}

/** The M1 pin (ADR-0007). Another model is a new index row, a re-embed and a change here (TOI-ADR-13). */
const M1_EMBEDDING_ROUTE: EmbeddingRoute = {
  providerKey: "workers_ai",
  model: "@cf/baai/bge-m3",
  dimensions: 1024,
  metric: "cosine",
};

/** Names only; the owner sets the values (T-004 §20.8). */
export interface EmbeddingEnv extends BudgetGatewayEnv {
  CONFIG_DB?: ConfigDbBinding | null | undefined;
  TOI_WORKERS_AI_ACCOUNT_ID?: string | undefined;
  TOI_WORKERS_AI_TOKEN?: string | undefined;
}

export interface PinnedEmbedder {
  embed(input: { job: EmbedJob; index: EmbeddingIndex; chunks: readonly ChunkToEmbed[] }): Promise<PinnedEmbedResult>;
  /**
   * Whether the kill switch lets the deployed provider run. For asking before a job is leased, so a
   * switched-off provider leaves the queue alone. `embed` still reads it again.
   */
  routeOpen(): Promise<boolean>;
}

/** Null when any binding is missing: the caller then leases nothing and the jobs wait. */
export function createProductionPinnedEmbedder(
  env: EmbeddingEnv,
  overrides: { providerSwitches?: ProviderSwitchReader; ledger?: BudgetLedgerExec; fetchImpl?: FetchImpl } = {},
): PinnedEmbedder | null {
  const accountId = env.TOI_WORKERS_AI_ACCOUNT_ID;
  if (!env.CONFIG_DB || !env.BUDGET_DB || !accountId || !env.TOI_WORKERS_AI_TOKEN) return null;
  const ledger = overrides.ledger ?? createBudgetLedgerExecFromSql({ binding: env.BUDGET_DB });
  if (ledger === null) return null;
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
    ledger,
  };
  return {
    embed: (input) => embedPinned(input, deps),
    routeOpen: async () =>
      (await readSwitch(providerSwitches, adapter.route.providerKey, SWITCH_TIMEOUT_MS)) === "on",
  };
}
