import { createHash } from "node:crypto";
import postgres from "postgres";

import type { DataClass } from "@/contracts/data-class";
import type { IngestionStage, JobExecutor } from "@/contracts/ingestion-job";
import { EmbeddingIndex } from "@/contracts/provider-route";

import type {
  ArtifactRow,
  ArtifactsOutcome,
  ChunkWriteRow,
  EmbeddingIndexReader,
  IndexJobApiPort,
  WriteChunksOutcome,
} from "./index-pull";
import type {
  AbortOutcome,
  AbortReason,
  ArtifactInput,
  CompleteOutcome,
  JobApiPort,
  LeaseRow,
  ObjectRefOutcome,
  RenewOutcome,
  RetargetOutcome,
  RetargetReason,
} from "./ocr-pull";
import type {
  PublishJobApiPort,
  PublishVersionOutcome,
} from "./publish-pull";

/**
 * Hyperdrive-backed `JobApiPort` for `toi_job_api` over `JOB_DB` (ADR-0005 §6, #134; T-211 PR-3a).
 *
 * Mirrors the SESSION_DB pattern: one short-lived `postgres` client per call, `prepare: false`,
 * `max: 1`, and `null` when the binding is missing so callers answer honest unavailable. The
 * presented worker token is hashed (SHA-256 hex) before any SQL — the compares match
 * `worker_credentials.token_hash` only (`scripts/worker-credential.mjs`).
 */

export type JobDbBinding = { connectionString: string };

export type JobSql = {
  <T extends Record<string, unknown> = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  end(options?: { timeout?: number }): Promise<void>;
};

export type JobDbDeps = {
  openSql?: () => JobSql;
  binding?: JobDbBinding | null;
};

function digestOf(credential: string): string {
  return createHash("sha256").update(credential, "utf8").digest("hex");
}

/** SHA-256 hex of a presented worker credential — what crosses the #170 binding hop. */
export function digestWorkerCredential(credential: string): string {
  return digestOf(credential);
}

function openFromBinding(binding: JobDbBinding): JobSql {
  return postgres(binding.connectionString, { prepare: false, max: 1 }) as unknown as JobSql;
}

/**
 * Close a client without letting a close failure replace the result (#357 N3): a lease, complete,
 * abort or dispatch may already have committed, and a reported failure invites a duplicate retry.
 * The error text is not logged (it can carry connection detail).
 */
async function closeQuietly(sql: JobSql, label: string): Promise<void> {
  try {
    await sql.end({ timeout: 5 });
  } catch {
    console.error(`${label} client close failed`, { step: "end" });
  }
}

function isPgCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code: unknown }).code === code;
}

/**
 * SQLSTATEs that, raised by `complete_parse_job_v1` or `write_chunks_v1`, mean the database refused
 * the **payload** — and the same payload is refused on every attempt (audit 2026-12-21):
 *
 * - `22P05` untranslatable character: a NUL (`\u0000`) in text the jsonb input cannot store;
 * - `22P02` invalid text representation: jsonb input it cannot parse (a lone UTF-16 surrogate);
 * - `22003` numeric value out of range: an index or count past its column's type;
 * - `22023` invalid parameter value: every `22023` these two RPCs raise is a set-shape check
 *   (`20261120212000_ocr_job_leases.sql`, `20261120217000_chunk_publish.sql`);
 * - `23514` check violation: a column CHECK (`body_text` length) or the write's own class /
 *   generation / reuse guards (`20261120217000_chunk_publish.sql`).
 *
 * Deliberately absent: serialization and deadlock (`40001`, `40P01`), cancellation (`57014`),
 * connection (`08*`), resources (`53*`), state (`55000`) and anything unnamed — those can succeed
 * on a later attempt, so they still throw and the reclaim retries them.
 */
const PAYLOAD_FAULT_CODES: ReadonlySet<string> = new Set(["22P05", "22P02", "22003", "22023", "23514"]);

function isPayloadFault(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const code = (err as { code: unknown }).code;
  return typeof code === "string" && PAYLOAD_FAULT_CODES.has(code);
}

function artifactsToSql(artifacts: readonly ArtifactInput[]): unknown {
  return artifacts.map((artifact) => {
    const row: Record<string, unknown> = {
      artifact_index: artifact.artifactIndex,
      body_text: artifact.bodyText,
    };
    if (artifact.locator !== undefined) row.locator = artifact.locator;
    if (artifact.confidence !== undefined) row.confidence = artifact.confidence;
    if (artifact.notes !== undefined) row.notes = artifact.notes;
    return row;
  });
}

function chunksToSql(chunks: readonly ChunkWriteRow[]): unknown {
  return chunks.map((chunk) => {
    const row: Record<string, unknown> = {
      chunk_index: chunk.chunkIndex,
      body_text: chunk.bodyText,
    };
    if (chunk.chunkId !== undefined) row.chunk_id = chunk.chunkId;
    if (chunk.locator !== undefined) row.locator = chunk.locator;
    if (chunk.dataClass !== undefined) row.data_class = chunk.dataClass;
    if (chunk.tokenCount !== undefined) row.token_count = chunk.tokenCount;
    if (chunk.embedding !== undefined) row.embedding = [...chunk.embedding];
    return row;
  });
}

function mapArtifactRows(rows: readonly Record<string, unknown>[]): ArtifactRow[] | null {
  const out: ArtifactRow[] = [];
  for (const row of rows) {
    if (typeof row.o_artifact_index !== "number" || typeof row.o_body_text !== "string") {
      return null;
    }
    const artifact: ArtifactRow = {
      artifactIndex: row.o_artifact_index,
      bodyText: row.o_body_text,
    };
    if (row.o_locator !== undefined && row.o_locator !== null) {
      if (typeof row.o_locator !== "object" || Array.isArray(row.o_locator)) return null;
      artifact.locator = row.o_locator as Record<string, unknown>;
    }
    out.push(artifact);
  }
  return out;
}

function expiresAtIso(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

/**
 * A SQL `bigint` as a JS number. The `postgres` driver returns int8 as a **string** (it cannot
 * promise the value fits a double), so `typeof … === "number"` is never true for `o_fence` against a
 * real database. Accepts a non-negative safe integer, or an all-digit string that is one; anything
 * else (non-numeric text, a negative, a fraction, a value past 2^53-1) is `null`.
 */
function asSafeBigint(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function asStage(value: unknown): IngestionStage | null {
  return value === "validate" || value === "extract" || value === "index" || value === "publish"
    ? value
    : null;
}

/** The recorded hash the worker compares against (#613). Without one the object is not handed over. */
function isContentHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function asExecutor(value: unknown): JobExecutor | null {
  return value === "cloud_worker" || value === "local_box" ? value : null;
}

function asDataClass(value: unknown): DataClass | null {
  return value === "public" || value === "internal" || value === "client_confidential" || value === "restricted"
    ? value
    : null;
}

function mapLeaseRow(row: Record<string, unknown>): LeaseRow | null {
  if (row.o_found !== true) return null;
  const stage = asStage(row.o_stage);
  const executor = asExecutor(row.o_executor);
  const dataClass = asDataClass(row.o_data_class);
  const fence = asSafeBigint(row.o_fence);
  if (
    typeof row.o_job_id !== "string" ||
    typeof row.o_organisation_id !== "string" ||
    typeof row.o_source_version_id !== "string" ||
    typeof row.o_parser_generation !== "string" ||
    typeof row.o_lease_token !== "string" ||
    typeof row.o_index_generation !== "number" ||
    fence === null ||
    typeof row.o_attempt !== "number" ||
    stage === null ||
    executor === null ||
    dataClass === null
  ) {
    return null;
  }
  return {
    jobId: row.o_job_id,
    organisationId: row.o_organisation_id,
    sourceVersionId: row.o_source_version_id,
    stage,
    executor,
    parserGeneration: row.o_parser_generation,
    indexGeneration: row.o_index_generation,
    dataClass,
    leaseToken: row.o_lease_token,
    fence,
    attempt: row.o_attempt,
  };
}

/**
 * Builds the port. Returns `null` when `JOB_DB` is unbound — honest unavailable for the HTTP
 * surface and for the cloud worker loop (SESSION_DB precedent).
 */
export function createJobApi(deps: JobDbDeps): JobApiPort | null {
  const open: (() => JobSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as JobDbBinding) : null);
  if (open === null) return null;
  const openSql = open;

  async function withSql<T>(run: (sql: JobSql) => Promise<T>): Promise<T> {
    const sql = openSql();
    try {
      return await run(sql);
    } finally {
      await closeQuietly(sql, "job api");
    }
  }

  return {
    async lease({ credential, stage, leaseSeconds }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql`
          select o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
                 o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
            from job_api.lease_parse_job_v1(${tokenHash}, ${stage}, ${leaseSeconds})
        `,
      );
      const row = rows[0];
      if (!row) return null;
      return mapLeaseRow(row);
    },

    async renew({ credential, jobId, leaseToken, fence, leaseSeconds }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string; o_expires_at: Date | string | null; o_fence: number | string | null }>`
          select o_outcome, o_expires_at, o_fence
            from job_api.renew_parse_lease_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${leaseSeconds}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "renewed") return { outcome: "refused" };
      const expiresAt = expiresAtIso(row.o_expires_at);
      const renewedFence = asSafeBigint(row.o_fence);
      if (expiresAt === null || renewedFence === null) return { outcome: "refused" };
      return { outcome: "renewed", expiresAt, fence: renewedFence } satisfies RenewOutcome;
    },

    async objectRefForLease({ credential, jobId, leaseToken, fence }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql`
          select o_found, o_object_ref, o_content_hash, o_data_class, o_executor
            from job_api.object_ref_for_lease_v2(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_found !== true) return { found: false } satisfies ObjectRefOutcome;
      const dataClass = asDataClass(row.o_data_class);
      const executor = asExecutor(row.o_executor);
      if (typeof row.o_object_ref !== "string" || !isContentHash(row.o_content_hash) || dataClass === null || executor === null) {
        return { found: false };
      }
      return { found: true, objectRef: row.o_object_ref, contentHash: row.o_content_hash, dataClass, executor };
    },

    async complete(args) {
      const tokenHash = digestOf(args.credential);
      const artifacts = artifactsToSql(args.artifacts);
      const notes = [...args.notes];
      // `::text::jsonb`, not `::jsonb`: a parameter the server types as jsonb is JSON-encoded by the
      // driver, and these are already JSON text — encoded twice they arrive as a jsonb *string* and
      // `complete_parse_job_v1` raises 22023. As text the driver passes the string through.
      try {
        const rows = await withSql(async (sql) =>
          sql<{ o_outcome: string; o_artifact_count: number | null }>`
            select o_outcome, o_artifact_count
              from job_api.complete_parse_job_v1(
                ${tokenHash},
                ${args.jobId}::uuid,
                ${args.leaseToken},
                ${args.fence},
                ${args.sourceVersionId}::uuid,
                ${args.stage},
                ${args.indexGeneration},
                ${JSON.stringify(artifacts)}::text::jsonb,
                ${JSON.stringify(notes)}::text::jsonb,
                ${args.confidence}
              )
          `,
        );
        const row = rows[0];
        if (!row) return { outcome: "refused" } satisfies CompleteOutcome;
        if (row.o_outcome === "completed" && typeof row.o_artifact_count === "number") {
          return { outcome: "completed", artifactCount: row.o_artifact_count };
        }
        if (row.o_outcome === "already_completed" && typeof row.o_artifact_count === "number") {
          return { outcome: "already_completed", artifactCount: row.o_artifact_count };
        }
        return { outcome: "refused" };
      } catch (err) {
        if (isPgCode(err, "42501")) return { outcome: "refused" };
        if (isPayloadFault(err)) return { outcome: "rejected" };
        throw err;
      }
    },

    async abort({ credential, jobId, leaseToken, fence, reason }: {
      credential: string;
      jobId: string;
      leaseToken: string;
      fence: number;
      reason: AbortReason;
    }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string }>`
          select o_outcome
            from job_api.abort_parse_job_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${reason}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "aborted") return { outcome: "refused" } satisfies AbortOutcome;
      return { outcome: "aborted" };
    },

    async retarget({ credential, jobId, leaseToken, fence, reason }: {
      credential: string;
      jobId: string;
      leaseToken: string;
      fence: number;
      reason: RetargetReason;
    }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string }>`
          select o_outcome
            from job_api.retarget_extract_job_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${reason}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "retargeted") return { outcome: "refused" } satisfies RetargetOutcome;
      return { outcome: "retargeted" };
    },
  };
}

export type DispatchOutboxResult = {
  processed: number;
  enqueued: number;
  skipped: number;
};

/**
 * Drain pending `extract_succeeded` → index, `index_succeeded` → publish and form capture → index
 * outbox rows (#99 stage key, #535). Capture rows of uploads are closed too, and are not in the counts. Separate from `JobApiPort` — the pull loop never calls this; the cron does.
 */
export async function dispatchOutboxEvents(
  deps: JobDbDeps,
  args: { credential: string; limit?: number },
): Promise<DispatchOutboxResult | null> {
  const open: (() => JobSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as JobDbBinding) : null);
  if (open === null) return null;

  const tokenHash = digestOf(args.credential);
  const limit = args.limit ?? 32;
  const sql = open();
  try {
    const rows = await sql<{
      o_processed: number;
      o_enqueued: number;
      o_skipped: number;
    }>`
      select o_processed, o_enqueued, o_skipped
        from job_api.dispatch_outbox_v1(${tokenHash}, ${limit})
    `;
    const row = rows[0];
    if (
      !row ||
      typeof row.o_processed !== "number" ||
      typeof row.o_enqueued !== "number" ||
      typeof row.o_skipped !== "number"
    ) {
      return { processed: 0, enqueued: 0, skipped: 0 };
    }
    return {
      processed: row.o_processed,
      enqueued: row.o_enqueued,
      skipped: row.o_skipped,
    };
  } finally {
    await closeQuietly(sql, "outbox dispatch");
  }
}

/**
 * Index-stage Job API over `JOB_DB` (T-113): lease `index`, read extract artifacts under the
 * lease compare, and write chunks/vectors through `write_chunks_v1`. Same digest discipline as
 * `createJobApi`.
 */
export function createIndexJobApi(deps: JobDbDeps): IndexJobApiPort | null {
  const open: (() => JobSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as JobDbBinding) : null);
  if (open === null) return null;
  const openSql = open;

  async function withSql<T>(run: (sql: JobSql) => Promise<T>): Promise<T> {
    const sql = openSql();
    try {
      return await run(sql);
    } finally {
      await closeQuietly(sql, "index job api");
    }
  }

  return {
    async lease({ credential, stage, leaseSeconds }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql`
          select o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
                 o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
            from job_api.lease_parse_job_v1(${tokenHash}, ${stage}, ${leaseSeconds})
        `,
      );
      const row = rows[0];
      if (!row) return null;
      return mapLeaseRow(row);
    },

    async renew({ credential, jobId, leaseToken, fence, leaseSeconds }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string; o_expires_at: Date | string | null; o_fence: number | string | null }>`
          select o_outcome, o_expires_at, o_fence
            from job_api.renew_parse_lease_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${leaseSeconds}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "renewed") return { outcome: "refused" };
      const expiresAt = expiresAtIso(row.o_expires_at);
      const renewedFence = asSafeBigint(row.o_fence);
      if (expiresAt === null || renewedFence === null) return { outcome: "refused" };
      return { outcome: "renewed", expiresAt, fence: renewedFence } satisfies RenewOutcome;
    },

    async abort({ credential, jobId, leaseToken, fence, reason }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string }>`
          select o_outcome
            from job_api.abort_parse_job_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${reason}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "aborted") return { outcome: "refused" } satisfies AbortOutcome;
      return { outcome: "aborted" };
    },

    async release({ credential, jobId, leaseToken, fence, reason }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string }>`
          select o_outcome
            from job_api.release_index_job_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${reason}
            )
        `,
      );
      const outcome = rows[0]?.o_outcome;
      return { outcome: outcome === "released" || outcome === "failed" ? outcome : "refused" };
    },

    async artifactsForLease({ credential, jobId, leaseToken, fence }) {
      const tokenHash = digestOf(credential);
      try {
        const rows = await withSql(async (sql) =>
          sql`
            select o_found, o_artifact_index, o_body_text, o_locator
              from job_api.artifacts_for_lease_v1(
                ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}
              )
          `,
        );
        const first = rows[0];
        if (!first || first.o_found !== true) return { found: false } satisfies ArtifactsOutcome;
        const mapped = mapArtifactRows(rows);
        if (mapped === null) return { found: false };
        return { found: true, artifacts: mapped };
      } catch (err) {
        if (isPgCode(err, "42501")) return { found: false };
        throw err;
      }
    },

    async writeChunks(args) {
      const tokenHash = digestOf(args.credential);
      const chunks = chunksToSql(args.chunks);
      try {
        const rows = await withSql(async (sql) =>
          sql<{
            o_outcome: string;
            o_chunk_count: number | null;
            o_vector_count: number | null;
            o_event_id: string | null;
          }>`
            select o_outcome, o_chunk_count, o_vector_count, o_event_id
              from job_api.write_chunks_v1(
                ${tokenHash},
                ${args.jobId}::uuid,
                ${args.leaseToken},
                ${args.fence},
                ${args.sourceVersionId}::uuid,
                ${args.indexGeneration},
                ${args.embeddingIndexId}::uuid,
                ${chunks}
              )
          `,
        );
        const row = rows[0];
        if (!row) return { outcome: "refused" } satisfies WriteChunksOutcome;
        if (
          row.o_outcome === "completed" &&
          typeof row.o_chunk_count === "number" &&
          typeof row.o_vector_count === "number"
        ) {
          return {
            outcome: "completed",
            chunkCount: row.o_chunk_count,
            vectorCount: row.o_vector_count,
            eventId: typeof row.o_event_id === "string" ? row.o_event_id : null,
          };
        }
        if (
          row.o_outcome === "already_completed" &&
          typeof row.o_chunk_count === "number" &&
          typeof row.o_vector_count === "number"
        ) {
          return {
            outcome: "already_completed",
            chunkCount: row.o_chunk_count,
            vectorCount: row.o_vector_count,
          };
        }
        return { outcome: "refused" };
      } catch (err) {
        if (isPgCode(err, "42501")) return { outcome: "refused" };
        // Raised by write_chunks_v1 for this case only (20261224220000_raise_releases_index.sql, #941).
        if (isPgCode(err, "TR001")) return { outcome: "class_raised" };
        if (isPayloadFault(err)) return { outcome: "rejected" };
        throw err;
      }
    },
  };
}

/**
 * The organisation's active embedding indexes for a leased index job (#552). A row that does not parse
 * throws: read as "no index", it would publish the version without vectors.
 */
export function createEmbeddingIndexReader(deps: JobDbDeps): EmbeddingIndexReader | null {
  const open: (() => JobSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as JobDbBinding) : null);
  if (open === null) return null;

  return {
    async embeddingIndexesForLease({ credential, jobId, leaseToken, fence }) {
      const sql = open();
      let rows: Record<string, unknown>[];
      try {
        rows = await sql`
          select o_found, o_data_class, o_index_id, o_index_key, o_provider_key, o_model, o_dimensions,
                 o_metric, o_generation, o_cleared_for
            from job_api.embedding_indexes_for_lease_v1(
              ${digestOf(credential)}, ${jobId}::uuid, ${leaseToken}, ${fence}
            )
        `;
      } finally {
        await closeQuietly(sql, "embedding index");
      }
      const first = rows[0];
      if (!first || first.o_found !== true) return { found: false };
      const dataClass = asDataClass(first.o_data_class);
      if (dataClass === null) throw new Error("embedding index read: unknown data class");
      const indexes = rows
        .filter((row) => row.o_index_id !== null)
        .map((row) => {
          if (typeof row.o_index_id !== "string") throw new Error("embedding index read: no id");
          const pin = EmbeddingIndex.parse({
            indexKey: row.o_index_key,
            providerKey: row.o_provider_key,
            model: row.o_model,
            dimensions: row.o_dimensions,
            metric: row.o_metric,
            generation: row.o_generation,
            status: "active",
            clearedFor: row.o_cleared_for,
          });
          return { id: row.o_index_id, ...pin };
        });
      return { found: true, dataClass, indexes };
    },
  };
}

/**
 * Publish-stage Job API over `JOB_DB` (T-113): lease `publish` and call
 * `job_api.publish_version_v1` by RPC name. `#219` owns the SQL body on the merge train —
 * this adapter does not vendor it; unit tests mock the port / SQL rows.
 */
export function createPublishJobApi(deps: JobDbDeps): PublishJobApiPort | null {
  const open: (() => JobSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as JobDbBinding) : null);
  if (open === null) return null;
  const openSql = open;

  async function withSql<T>(run: (sql: JobSql) => Promise<T>): Promise<T> {
    const sql = openSql();
    try {
      return await run(sql);
    } finally {
      await closeQuietly(sql, "publish job api");
    }
  }

  return {
    async lease({ credential, stage, leaseSeconds }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql`
          select o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
                 o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
            from job_api.lease_parse_job_v1(${tokenHash}, ${stage}, ${leaseSeconds})
        `,
      );
      const row = rows[0];
      if (!row) return null;
      return mapLeaseRow(row);
    },

    async renew({ credential, jobId, leaseToken, fence, leaseSeconds }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string; o_expires_at: Date | string | null; o_fence: number | string | null }>`
          select o_outcome, o_expires_at, o_fence
            from job_api.renew_parse_lease_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${leaseSeconds}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "renewed") return { outcome: "refused" };
      const expiresAt = expiresAtIso(row.o_expires_at);
      const renewedFence = asSafeBigint(row.o_fence);
      if (expiresAt === null || renewedFence === null) return { outcome: "refused" };
      return { outcome: "renewed", expiresAt, fence: renewedFence } satisfies RenewOutcome;
    },

    async abort({ credential, jobId, leaseToken, fence, reason }) {
      const tokenHash = digestOf(credential);
      const rows = await withSql(async (sql) =>
        sql<{ o_outcome: string }>`
          select o_outcome
            from job_api.abort_parse_job_v1(
              ${tokenHash}, ${jobId}::uuid, ${leaseToken}, ${fence}, ${reason}
            )
        `,
      );
      const row = rows[0];
      if (!row || row.o_outcome !== "aborted") return { outcome: "refused" } satisfies AbortOutcome;
      return { outcome: "aborted" };
    },

    async publishVersion(args) {
      const tokenHash = digestOf(args.credential);
      // Call by SQL name (no generated Database types required). #219 owns the function body.
      try {
        const rows = await withSql(async (sql) =>
          sql<{
            o_outcome: string;
            o_source_id: string | null;
            o_source_version_id: string | null;
            o_previous_version_id: string | null;
            o_published_at: Date | string | null;
            o_event_id: string | null;
          }>`
            select o_outcome, o_source_id, o_source_version_id, o_previous_version_id,
                   o_published_at, o_event_id
              from job_api.publish_version_v1(
                ${tokenHash},
                ${args.jobId}::uuid,
                ${args.leaseToken},
                ${args.fence},
                ${args.sourceVersionId}::uuid,
                ${args.indexGeneration}
              )
          `,
        );
        const row = rows[0];
        if (!row) return { outcome: "refused" } satisfies PublishVersionOutcome;
        if (
          row.o_outcome === "published" &&
          typeof row.o_source_id === "string" &&
          typeof row.o_source_version_id === "string"
        ) {
          const publishedAt = expiresAtIso(row.o_published_at);
          if (publishedAt === null) return { outcome: "refused" };
          return {
            outcome: "published",
            sourceId: row.o_source_id,
            sourceVersionId: row.o_source_version_id,
            previousVersionId:
              typeof row.o_previous_version_id === "string" ? row.o_previous_version_id : null,
            publishedAt,
            eventId: typeof row.o_event_id === "string" ? row.o_event_id : null,
          };
        }
        if (
          row.o_outcome === "already_published" &&
          typeof row.o_source_id === "string" &&
          typeof row.o_source_version_id === "string"
        ) {
          return {
            outcome: "already_published",
            sourceId: row.o_source_id,
            sourceVersionId: row.o_source_version_id,
            previousVersionId:
              typeof row.o_previous_version_id === "string" ? row.o_previous_version_id : null,
          };
        }
        // TOI-013: parked for a T-213 review decision; the job is finished, no pointer moved.
        if (
          row.o_outcome === "awaiting_review" &&
          typeof row.o_source_id === "string" &&
          typeof row.o_source_version_id === "string"
        ) {
          return { outcome: "awaiting_review", sourceId: row.o_source_id, sourceVersionId: row.o_source_version_id };
        }
        return { outcome: "refused" };
      } catch (err) {
        if (isPgCode(err, "42501") || isPgCode(err, "42883")) return { outcome: "refused" };
        throw err;
      }
    },
  };
}

/**
 * Lease compare using a credential **hash** already computed by the app Worker (#170).
 * The service-binding hop must not carry the raw token; this is the only SQL entry that
 * accepts the digest as-is.
 *
 * A query that fails throws, like every other call here. Read as "no row", it would make the local box
 * cancel a good document (#550).
 */
export async function lookupObjectRefByTokenHash(
  deps: JobDbDeps,
  args: { tokenHash: string; jobId: string; leaseToken: string; fence: number },
): Promise<ObjectRefOutcome> {
  const open: (() => JobSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as JobDbBinding) : null);
  if (open === null) return { found: false };

  const sql = open();
  try {
    const rows = await sql`
      select o_found, o_object_ref, o_content_hash, o_data_class, o_executor
        from job_api.object_ref_for_lease_v2(
          ${args.tokenHash}, ${args.jobId}::uuid, ${args.leaseToken}, ${args.fence}
        )
    `;
    const row = rows[0];
    if (!row || row.o_found !== true) return { found: false };
    const dataClass = asDataClass(row.o_data_class);
    const executor = asExecutor(row.o_executor);
    if (typeof row.o_object_ref !== "string" || !isContentHash(row.o_content_hash) || dataClass === null || executor === null) {
      return { found: false };
    }
    return { found: true, objectRef: row.o_object_ref, contentHash: row.o_content_hash, dataClass, executor };
  } finally {
    await closeQuietly(sql, "object ref lookup");
  }
}
