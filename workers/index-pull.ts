import { IngestionJobPayload } from "@/contracts/ingestion-job";
import { maxDataClass, type DataClass } from "@/contracts/data-class";
import type { EmbeddingIndex } from "@/contracts/provider-route";
import {
  EMBED_FAILURE_SCOPE,
  type EmbedFailureScope,
  type EmbedUnavailableReason,
} from "@/platform/gateway/embed";
import type { Chunk } from "@/platform/knowledge/chunker";
import type { EmbeddingRefusalReason } from "@/platform/retrieval/embeddings";

import type {
  AbortOutcome,
  AbortReason,
  LeaseHolder,
  LeaseRow,
  RenewOutcome,
} from "./ocr-pull";
import { DEFAULT_LEASE_SECONDS, DEFAULT_MAX_JOBS_PER_INVOCATION } from "./ocr-pull";

/**
 * Cloud **index-stage** consumer (T-113 follow-up): lease `index` → load extract artifacts →
 * chunk → embed (injected ports) → `job_api.write_chunks_v1`.
 *
 * Mirrors `ocr-pull.ts` discipline: no listener, tenant only from the leased job row, closed
 * event vocabulary, fail closed without a credential. The production embed port is
 * `index-embed.ts` over the gateway's pinned embedder (#552), which refuses on clearance before
 * contacting a provider (plan §12.4); tests inject fixture vectors.
 *
 * Publish (`publish_version_v1`) is a separate stage in `publish-pull.ts`, keyed off
 * `index_succeeded` outbox dispatch.
 */

export type { LeaseRow, LeaseHolder, RenewOutcome, AbortOutcome };

/** One extract artifact as the index loop consumes it (shape from `extraction_artifacts`). */
export interface ArtifactRow {
  artifactIndex: number;
  bodyText: string;
  locator?: Record<string, unknown> | undefined;
}

export type ArtifactsOutcome =
  | { found: true; artifacts: readonly ArtifactRow[] }
  | { found: false };

/** One chunk payload for `job_api.write_chunks_v1` (snake keys are applied by the JOB_DB adapter). */
export interface ChunkWriteRow {
  chunkIndex: number;
  bodyText: string;
  chunkId?: string | undefined;
  locator?: Record<string, unknown> | undefined;
  dataClass?: DataClass | undefined;
  tokenCount?: number | undefined;
  embedding?: readonly number[] | undefined;
}

export type WriteChunksOutcome =
  | { outcome: "completed"; chunkCount: number; vectorCount: number; eventId: string | null }
  | { outcome: "already_completed"; chunkCount: number; vectorCount: number }
  | { outcome: "refused" }
  /** The database refused the chunk set itself; ends as `quality_failed` (audit 2026-12-21). */
  | { outcome: "rejected" }
  /** The class was raised after the worker read it (#941). Nothing is stored, and the lease still holds. */
  | { outcome: "class_raised" };

/**
 * An outage gives the attempt back. So does `embedding_budget_refused`, which waits longer and which the
 * operator can see (#819). `embedding_failed` uses it up, because the document may be at
 * fault. `embedding_provider_error` uses it up too and is held longer after each try: the failure is
 * not the document's, but the try left spend booked, and booked tries are capped (#703 E2).
 * `class_raised` uses it up as well, so repeated raises cannot keep a job going (#941).
 */
export type ReleaseReason =
  | "embedding_route_unavailable"
  | "embedding_budget_refused"
  | "embedding_failed"
  | "embedding_provider_error"
  | "class_raised";

export type ReleaseOutcome =
  | { outcome: "released" }
  /** That was the last attempt: the job ended as `failed` / `retries_exhausted`. */
  | { outcome: "failed" }
  | { outcome: "refused" };

/**
 * Job-API surface the index loop needs. `lease` is always `stage: "index"` — extract stays on
 * `ocr-pull`. Adapter hashes the credential before SQL (#134).
 */
export interface IndexJobApiPort {
  lease(args: {
    credential: string;
    stage: "index";
    leaseSeconds: number;
  }): Promise<LeaseRow | null>;
  renew(args: LeaseHolder & { credential: string; leaseSeconds: number }): Promise<RenewOutcome>;
  abort(args: LeaseHolder & { credential: string; reason: AbortReason }): Promise<AbortOutcome>;
  /** Back to the queue, held for a while (#552, #703 E2). */
  release(args: LeaseHolder & { credential: string; reason: ReleaseReason }): Promise<ReleaseOutcome>;
  artifactsForLease(args: LeaseHolder & { credential: string }): Promise<ArtifactsOutcome>;
  writeChunks(
    args: LeaseHolder & {
      credential: string;
      sourceVersionId: string;
      indexGeneration: number;
      embeddingIndexId: string | null;
      chunks: readonly ChunkWriteRow[];
    },
  ): Promise<WriteChunksOutcome>;
}

/** An organisation's active index, as the lease holder may read it. */
export type LeasedEmbeddingIndex = EmbeddingIndex & { id: string };

export type EmbeddingIndexesOutcome =
  /** `dataClass` is the higher of the job's class and the version's class now. */
  | { found: true; dataClass: DataClass; indexes: readonly LeasedEmbeddingIndex[] }
  | { found: false };

export interface EmbeddingIndexReader {
  embeddingIndexesForLease(args: LeaseHolder & { credential: string }): Promise<EmbeddingIndexesOutcome>;
}

export interface IndexChunkerInput {
  sourceVersionId: string;
  parserGeneration: string;
  dataClass: DataClass;
  artifacts: readonly ArtifactRow[];
}

export interface IndexChunkerPort {
  chunk(input: IndexChunkerInput): Promise<readonly Chunk[]>;
}

export type IndexEmbedUnavailableReason =
  | EmbedUnavailableReason
  | "index_generation_mismatch"
  | "index_ambiguous";

const FAILURE_SCOPE: Readonly<Record<IndexEmbedUnavailableReason, EmbedFailureScope>> = {
  ...EMBED_FAILURE_SCOPE,
  index_generation_mismatch: "index",
  index_ambiguous: "index",
};

/**
 * Why a version was written without vectors, in the embedding planner's words (#13(4)):
 * `index_not_active` when the organisation has no active index, otherwise its class is not cleared.
 */
export type LexicalOnlyReason = Extract<
  EmbeddingRefusalReason,
  "class_not_cleared_for_index" | "index_not_active"
>;

export type IndexEmbedResult =
  | {
      outcome: "embedded";
      embeddingIndexId: string;
      vectors: ReadonlyMap<string, readonly number[]>;
      /** The version's class now, when it was read; the chunks are written under it if it is higher. */
      dataClass?: DataClass;
    }
  /** No active index cleared for any chunk of this version — lexical-only write is legitimate. */
  | { outcome: "lexical_only"; reason: LexicalOnlyReason; dataClass?: DataClass }
  /**
   * No vectors while an index is cleared for some chunk — never omit the id. The reason decides whether
   * the job waits without limit or uses up an attempt (`FAILURE_SCOPE`); none given means an outage.
   * `booked`: the try left spend booked, so it uses up an attempt whatever the reason (#703 E2).
   */
  | { outcome: "route_unavailable"; reason?: IndexEmbedUnavailableReason; booked?: boolean }
  /** The document itself cannot be embedded; every attempt would end the same way. */
  | { outcome: "refused"; reason: Extract<AbortReason, "clearance_refused" | "quality_failed"> }
  /** The index read answered nothing: the lease is gone, or the version is. */
  | { outcome: "lease_refused" };

export interface IndexEmbedPort {
  /** Asked before anything is leased; false leaves the jobs queued. Absent means open. */
  routeOpen?(): Promise<boolean>;
  embed(input: {
    /** The live lease, for reading the index under the same compare as every other job call. */
    lease: LeaseHolder & { credential: string };
    organisationId: string;
    indexGeneration: number;
    dataClass: DataClass;
    chunks: readonly Chunk[];
  }): Promise<IndexEmbedResult>;
}

export type IndexWorkerEvent =
  | { kind: "credential_unavailable" }
  | { kind: "no_work" }
  | { kind: "leased"; jobId: string; attempt: number; dataClass: DataClass }
  | { kind: "lease_row_rejected"; jobId: string }
  | { kind: "lease_lost"; jobId: string }
  | { kind: "artifacts_refused"; jobId: string }
  | { kind: "chunk_set_empty"; jobId: string }
  | { kind: "embed_unavailable"; jobId: string; reason: string }
  | { kind: "mutation_refused"; jobId: string; call: "writeChunks" | "abort" | "release" }
  | { kind: "content_rejected"; jobId: string; call: "writeChunks" }
  | { kind: "class_raised"; jobId: string }
  /** `lexicalOnlyReason` is present only when the version was left without vectors. */
  | {
      kind: "completed" | "already_completed";
      jobId: string;
      chunks: number;
      vectors: number;
      lexicalOnlyReason?: LexicalOnlyReason;
    }
  | { kind: "released"; jobId: string }
  /** Its last attempt is used up; the reason is in the `embed_unavailable` or `class_raised` event before it. */
  | { kind: "failed"; jobId: string }
  | { kind: "aborted"; jobId: string; reason: AbortReason };

export type IndexIterationOutcome =
  | { action: "credential_missing" }
  | { action: "no_work" }
  | { action: "lease_row_rejected" }
  | { action: "lease_lost" }
  | { action: "completed"; chunkCount: number; vectorCount: number }
  | { action: "already_completed"; chunkCount: number; vectorCount: number }
  | { action: "aborted"; reason: AbortReason }
  /** Waiting in the queue again. `tryNext`: whether the next job could fare better in this pull. */
  | { action: "released"; tryNext: boolean }
  /** Its last attempt is used up. `tryNext` as above. */
  | { action: "failed"; tryNext: boolean }
  | { action: "refused" };

export interface IndexWorkerDeps {
  jobApi: IndexJobApiPort;
  credential: () => string | undefined;
  chunker: IndexChunkerPort;
  embed: IndexEmbedPort;
  leaseSeconds: number;
  log: (event: IndexWorkerEvent) => void;
  now: () => number;
}

export function createIndexWorkerDeps(options: {
  jobApi: IndexJobApiPort;
  chunker: IndexChunkerPort;
  embed: IndexEmbedPort;
  credential?: () => string | undefined;
  leaseSeconds?: number;
  log?: (event: IndexWorkerEvent) => void;
  now?: () => number;
  /** Env fallback for the worker token when `credential` is omitted. */
  env?: { TOI_WORKER_TOKEN?: string | undefined };
}): IndexWorkerDeps {
  return {
    jobApi: options.jobApi,
    chunker: options.chunker,
    embed: options.embed,
    credential:
      options.credential ?? (() => options.env?.TOI_WORKER_TOKEN),
    leaseSeconds: options.leaseSeconds ?? DEFAULT_LEASE_SECONDS,
    log: options.log ?? (() => undefined),
    now: options.now ?? Date.now,
  };
}

async function leaseIsStillHeld(
  deps: IndexWorkerDeps,
  credential: string,
  holder: LeaseHolder,
): Promise<boolean> {
  const renewed = await deps.jobApi.renew({
    credential,
    ...holder,
    leaseSeconds: deps.leaseSeconds,
  });
  return renewed.outcome === "renewed";
}

function chunksToWriteRows(
  chunks: readonly Chunk[],
  vectors: ReadonlyMap<string, readonly number[]> | null,
  versionClass: DataClass,
): ChunkWriteRow[] {
  return chunks.map((chunk) => {
    const row: ChunkWriteRow = {
      chunkIndex: chunk.ordinal,
      bodyText: chunk.text,
      chunkId: chunk.chunkId,
      // A version raised since the job was queued (T-213): write_chunks_v1 refuses a lower class.
      dataClass: maxDataClass([chunk.dataClass, versionClass]),
    };
    const locator: Record<string, unknown> = {};
    // Keys stay inside the knowledge_chunks.locator CHECK: page a number, section/table strings.
    if (chunk.page !== undefined) locator.page = chunk.page;
    if (chunk.section !== undefined) locator.section = chunk.section;
    if (chunk.table !== undefined) locator.table = chunk.table;
    if (chunk.hidden) locator.hidden = true;
    if (chunk.headings.length > 0) locator.headings = chunk.headings;
    if (Object.keys(locator).length > 0) row.locator = locator;
    const embedding = vectors?.get(chunk.chunkId);
    if (embedding !== undefined) row.embedding = embedding;
    return row;
  });
}

/** One index job, start to finish. Platform refusals become outcomes, not throws. */
export async function runIndexWorkerIteration(
  deps: IndexWorkerDeps,
): Promise<IndexIterationOutcome> {
  const credential = deps.credential();
  if (credential === undefined || credential.length === 0) {
    deps.log({ kind: "credential_unavailable" });
    return { action: "credential_missing" };
  }

  const lease = await deps.jobApi.lease({
    credential,
    stage: "index",
    leaseSeconds: deps.leaseSeconds,
  });
  if (lease === null) {
    deps.log({ kind: "no_work" });
    return { action: "no_work" };
  }
  deps.log({
    kind: "leased",
    jobId: lease.jobId,
    attempt: lease.attempt,
    dataClass: lease.dataClass,
  });

  if (lease.executor !== "cloud_worker" || lease.stage !== "index") {
    deps.log({ kind: "lease_row_rejected", jobId: lease.jobId });
    return { action: "lease_row_rejected" };
  }

  const parsed = IngestionJobPayload.safeParse({
    jobId: lease.jobId,
    organisationId: lease.organisationId,
    sourceVersionId: lease.sourceVersionId,
    stage: lease.stage,
    executor: lease.executor,
    dataClass: lease.dataClass,
    parserGeneration: lease.parserGeneration,
    indexGeneration: lease.indexGeneration,
    attempt: lease.attempt,
    leaseToken: lease.leaseToken,
    issuedAt: new Date(deps.now()).toISOString(),
  });
  if (!parsed.success) {
    deps.log({ kind: "lease_row_rejected", jobId: lease.jobId });
    return { action: "lease_row_rejected" };
  }
  const payload = parsed.data;
  const holder: LeaseHolder = {
    jobId: lease.jobId,
    leaseToken: lease.leaseToken,
    fence: lease.fence,
  };

  const refuseOrLose = async (
    call: "writeChunks" | "abort" | "release",
    contentReason?: AbortReason,
  ): Promise<IndexIterationOutcome> => {
    deps.log({ kind: "mutation_refused", jobId: holder.jobId, call });
    if (!(await leaseIsStillHeld(deps, credential, holder))) {
      deps.log({ kind: "lease_lost", jobId: holder.jobId });
      return { action: "lease_lost" };
    }
    if (contentReason !== undefined) return abortWith(contentReason);
    return { action: "refused" };
  };

  const abortWith = async (reason: AbortReason): Promise<IndexIterationOutcome> => {
    const aborted = await deps.jobApi.abort({ credential, ...holder, reason });
    if (aborted.outcome === "aborted") {
      deps.log({ kind: "aborted", jobId: holder.jobId, reason });
      return { action: "aborted", reason };
    }
    return refuseOrLose("abort");
  };

  const releaseWith = async (reason: ReleaseReason, tryNext: boolean): Promise<IndexIterationOutcome> => {
    const released = await deps.jobApi.release({ credential, ...holder, reason });
    if (released.outcome === "refused") return refuseOrLose("release");
    deps.log({ kind: released.outcome, jobId: holder.jobId });
    return { action: released.outcome, tryNext };
  };

  /** A read under the lease answered nothing: either the lease is lost or the version is gone. */
  const goneOrLost = async (): Promise<IndexIterationOutcome> => {
    if (!(await leaseIsStillHeld(deps, credential, holder))) {
      deps.log({ kind: "lease_lost", jobId: holder.jobId });
      return { action: "lease_lost" };
    }
    return abortWith("object_missing");
  };

  const artifacts = await deps.jobApi.artifactsForLease({ credential, ...holder });
  if (!artifacts.found) {
    deps.log({ kind: "artifacts_refused", jobId: holder.jobId });
    return goneOrLost();
  }
  if (artifacts.artifacts.length < 1) {
    deps.log({ kind: "chunk_set_empty", jobId: holder.jobId });
    return abortWith("quality_failed");
  }

  const chunks = await deps.chunker.chunk({
    sourceVersionId: payload.sourceVersionId,
    parserGeneration: payload.parserGeneration,
    dataClass: payload.dataClass,
    artifacts: artifacts.artifacts,
  });
  if (chunks.length < 1) {
    deps.log({ kind: "chunk_set_empty", jobId: holder.jobId });
    return abortWith("quality_failed");
  }

  const embedResult = await deps.embed.embed({
    lease: { credential, ...holder },
    organisationId: payload.organisationId,
    indexGeneration: payload.indexGeneration,
    dataClass: payload.dataClass,
    chunks,
  });

  if (embedResult.outcome === "lease_refused") return goneOrLost();
  if (embedResult.outcome === "refused") return abortWith(embedResult.reason);
  if (embedResult.outcome === "route_unavailable") {
    if (embedResult.reason !== undefined) {
      deps.log({ kind: "embed_unavailable", jobId: holder.jobId, reason: embedResult.reason });
    }
    const scope = embedResult.reason === undefined ? "route" : FAILURE_SCOPE[embedResult.reason];
    const reason: ReleaseReason =
      scope === "document"
        ? "embedding_failed"
        : embedResult.booked === true
          ? "embedding_provider_error"
          : embedResult.reason === "budget_refused"
            ? "embedding_budget_refused"
            : "embedding_route_unavailable";
    return releaseWith(reason, scope !== "route");
  }

  const embeddingIndexId =
    embedResult.outcome === "embedded" ? embedResult.embeddingIndexId : null;
  const vectors = embedResult.outcome === "embedded" ? embedResult.vectors : null;
  const whyNoVectors =
    embedResult.outcome === "lexical_only" ? { lexicalOnlyReason: embedResult.reason } : {};
  const writeRows = chunksToWriteRows(chunks, vectors, embedResult.dataClass ?? payload.dataClass);

  if (!(await leaseIsStillHeld(deps, credential, holder))) {
    deps.log({ kind: "lease_lost", jobId: holder.jobId });
    return { action: "lease_lost" };
  }

  const written = await deps.jobApi.writeChunks({
    credential,
    ...holder,
    sourceVersionId: payload.sourceVersionId,
    indexGeneration: payload.indexGeneration,
    embeddingIndexId,
    chunks: writeRows,
  });

  if (written.outcome === "completed") {
    deps.log({
      kind: "completed",
      jobId: holder.jobId,
      chunks: written.chunkCount,
      vectors: written.vectorCount,
      ...whyNoVectors,
    });
    return {
      action: "completed",
      chunkCount: written.chunkCount,
      vectorCount: written.vectorCount,
    };
  }
  if (written.outcome === "already_completed") {
    deps.log({
      kind: "already_completed",
      jobId: holder.jobId,
      chunks: written.chunkCount,
      vectors: written.vectorCount,
      ...whyNoVectors,
    });
    return {
      action: "already_completed",
      chunkCount: written.chunkCount,
      vectorCount: written.vectorCount,
    };
  }

  if (written.outcome === "class_raised") {
    // The next lease reads the new class, and embeds again only if an index is cleared for it.
    deps.log({ kind: "class_raised", jobId: holder.jobId });
    return releaseWith("class_raised", true);
  }

  if (written.outcome === "rejected") {
    // Same set, same refusal on every attempt: end it instead of letting the reclaim retry it.
    deps.log({ kind: "content_rejected", jobId: holder.jobId, call: "writeChunks" });
    return abortWith("quality_failed");
  }

  return refuseOrLose("writeChunks", "source_revoked");
}

export async function runIndexWorkerPull(
  deps: IndexWorkerDeps,
  options: { maxJobs?: number } = {},
): Promise<IndexIterationOutcome[]> {
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS_PER_INVOCATION;
  const outcomes: IndexIterationOutcome[] = [];
  for (let taken = 0; taken < maxJobs; taken += 1) {
    const outcome = await runIndexWorkerIteration(deps);
    outcomes.push(outcome);
    if (
      outcome.action === "no_work" ||
      outcome.action === "credential_missing" ||
      outcome.action === "lease_row_rejected" ||
      outcome.action === "lease_lost" ||
      // The next job would meet the same outage.
      ((outcome.action === "released" || outcome.action === "failed") && !outcome.tryNext)
    ) {
      break;
    }
  }
  return outcomes;
}
