import { createProductionPinnedEmbedder, type EmbeddingEnv } from "@/platform/gateway/embed";
import { chunkExtractedText, DEFAULT_MAX_CHUNK_CHARS, type PageText } from "@/platform/knowledge/chunker";

import {
  createEmbeddingIndexReader,
  createIndexJobApi,
  createJobApi,
  createPublishJobApi,
  dispatchOutboxEvents,
  type DispatchOutboxResult,
  type JobDbBinding,
} from "./job-db";
import { createCloudExtractor } from "./cloud-extractor";
import { createPinnedIndexEmbed } from "./index-embed";
import {
  createIndexWorkerDeps,
  runIndexWorkerPull,
  type IndexChunkerPort,
  type IndexEmbedPort,
  type IndexIterationOutcome,
  type IndexWorkerEvent,
} from "./index-pull";
import {
  createCloudWorkerDeps,
  runCloudWorkerPull,
  type CloudWorkerEnv,
  type ExtractorPort,
  type IterationOutcome,
  type WorkerEvent,
} from "./ocr-pull";
import {
  createPublishWorkerDeps,
  runPublishWorkerPull,
  type PublishIterationOutcome,
  type PublishJobApiPort,
  type PublishWorkerEvent,
} from "./publish-pull";

/**
 * Cron entry for the extraction deployment (#170): `triggers.crons` → `scheduled()` →
 * outbox dispatch (#99) then extract / index / publish pulls, each bounded by
 * `DEFAULT_MAX_JOBS_PER_INVOCATION` and each isolated: a pull that throws is recorded as
 * `{ skipped: "<stage>_pull_failed" }` and the later pulls still run.
 *
 * Outbox dispatch runs whenever `JOB_DB` + `TOI_WORKER_TOKEN` are bound. Extract pull runs with the
 * T-212-backed port from `resolveCloudExtractor()`. Index pull stays idle until `resolveIndexEmbed()`
 * finds its bindings, and while the embedding provider's kill switch is off; its jobs then wait queued.
 * Publish pull runs whenever JOB_DB + token are bound; `job_api.publish_version_v1` applies T-213's
 * publication rule, so an unreviewed version is parked in `awaiting_review`, never published (TOI-013).
 *
 * The tick is the loops' only caller, so `deps.log` is the one place their events can surface: each
 * pull is handed it, minus the empty-queue answer.
 */

export type ScheduledEnv = CloudWorkerEnv &
  EmbeddingEnv & {
    JOB_DB?: JobDbBinding;
    TOI_WORKER_TOKEN?: string;
  };

type LoopEvent = WorkerEvent | IndexWorkerEvent | PublishWorkerEvent;

/**
 * Everything a tick can report: its own two markers and the three loops' events. The loops' unions
 * are closed vocabulary, counts and uuids, and every `reason` the tick itself gives is a literal from
 * this file: a thrown error becomes a marker and is never quoted. So no event has a URL, an object
 * key, a credential or document words, and a sink may write one as it stands (AGENTS §4.6).
 */
export type ScheduledEvent =
  | { kind: "scheduled_skip"; reason: string }
  | { kind: "outbox_dispatch"; result: DispatchOutboxResult }
  | LoopEvent;

export type ScheduledDeps = {
  extractor?: ExtractorPort | null;
  indexChunker?: IndexChunkerPort | null;
  indexEmbed?: IndexEmbedPort | null;
  /**
   * Publish Job API override. `null` keeps the pull idle (tests). Omitted → bind from
   * `JOB_DB` via `createPublishJobApi` (production cron).
   */
  publishJobApi?: PublishJobApiPort | null;
  fetchImpl?: typeof fetch;
  log?: (event: ScheduledEvent) => void;
  /** Override outbox dispatch in tests; default calls `dispatchOutboxEvents`. */
  dispatchOutbox?: (env: ScheduledEnv) => Promise<DispatchOutboxResult | null | { skipped: string }>;
};

export type ScheduledTickResult = {
  outbox: DispatchOutboxResult | { skipped: string };
  pull: IterationOutcome[] | { skipped: string };
  indexPull: IndexIterationOutcome[] | { skipped: string };
  publishPull: PublishIterationOutcome[] | { skipped: string };
};

/**
 * T-212-backed cloud extractor (#135). Returns a port so cron pull leases extract jobs.
 */
export function resolveCloudExtractor(): ExtractorPort | null {
  return createCloudExtractor();
}

/**
 * The gateway's pinned embedder over this deployment's bindings (#552). Null while any is missing: the
 * index loop then leases nothing, rather than publishing documents without vectors.
 */
export function resolveIndexEmbed(
  env: EmbeddingEnv & { JOB_DB?: JobDbBinding | undefined },
): IndexEmbedPort | null {
  const jobApi = createEmbeddingIndexReader({ binding: env.JOB_DB ?? null });
  const embedder = createProductionPinnedEmbedder(env);
  if (jobApi === null || embedder === null) return null;
  return createPinnedIndexEmbed({ jobApi, embedder });
}

/** Chunks one version may hold (`write_chunks_v1`); more are refused and the document fails. */
const MAX_CHUNKS = 2000;
/** How far a document with too many chunks is packed more coarsely instead (#534). */
const MAX_LARGE_DOCUMENT_CHUNK_CHARS = 8 * DEFAULT_MAX_CHUNK_CHARS;

/**
 * Default chunker: in-process `chunkExtractedText` over the extract artifacts, in artifact order.
 * Each artifact's own `page` / `section` / `table` locator (F12, the same CHECKed shape as
 * `knowledge_chunks.locator`) is passed through when it has the right type, and nothing else: a DOCX
 * section or an XLSX cell never gets a page number made up for it.
 */
export function createDefaultIndexChunker(): IndexChunkerPort {
  return {
    async chunk(input) {
      const pages: PageText[] = [...input.artifacts]
        .sort((a, b) => a.artifactIndex - b.artifactIndex)
        .filter((artifact) => artifact.bodyText.trim().length > 0)
        .map((artifact) => {
          const { page, section, table } = artifact.locator ?? {};
          return {
            text: artifact.bodyText,
            ...(typeof page === "number" ? { page } : {}),
            ...(typeof section === "string" ? { section } : {}),
            ...(typeof table === "string" ? { table } : {}),
          };
        });
      if (pages.length === 0) return [];
      const chunk = (maxChars: number) =>
        chunkExtractedText({
          sourceVersionId: input.sourceVersionId,
          parserGeneration: input.parserGeneration,
          dataClass: input.dataClass,
          pages,
          maxChars,
        });
      let maxChars = DEFAULT_MAX_CHUNK_CHARS;
      let chunks = await chunk(maxChars);
      while (chunks.length > MAX_CHUNKS && maxChars < MAX_LARGE_DOCUMENT_CHUNK_CHARS) {
        maxChars *= 2;
        chunks = await chunk(maxChars);
      }
      return chunks;
    },
  };
}

const DEFAULT_OUTBOX_LIMIT = 32;

async function defaultDispatchOutbox(env: ScheduledEnv): Promise<DispatchOutboxResult | null | { skipped: string }> {
  if (env.JOB_DB === undefined) return { skipped: "job_db_unbound" };
  const token = env.TOI_WORKER_TOKEN;
  if (token === undefined || token.length === 0) return { skipped: "worker_token_missing" };
  return dispatchOutboxEvents({ binding: env.JOB_DB }, { credential: token, limit: DEFAULT_OUTBOX_LIMIT });
}

/**
 * One cron tick: drain extract_succeeded → index and index_succeeded → publish, then
 * (if wired) extract + index pulls, and always the publish pull when JOB_DB is bound.
 */
export async function runScheduledTick(
  env: ScheduledEnv,
  deps: ScheduledDeps = {},
): Promise<ScheduledTickResult> {
  const dispatch = deps.dispatchOutbox ?? defaultDispatchOutbox;
  let outbox: DispatchOutboxResult | { skipped: string };
  try {
    const raw = await dispatch(env);
    if (raw === null) {
      outbox = { skipped: "job_db_unbound" };
    } else {
      outbox = raw;
    }
  } catch {
    outbox = { skipped: "dispatch_refused" };
  }
  if ("processed" in outbox) {
    deps.log?.({ kind: "outbox_dispatch", result: outbox });
  } else {
    deps.log?.({ kind: "scheduled_skip", reason: outbox.skipped });
  }

  // Each pull drains its own stage queue, so one that throws must not stop the ones after it.
  const pull = await isolatePull("extract_pull_failed", deps, () => runScheduledCloudPull(env, deps));
  const indexPull = await isolatePull("index_pull_failed", deps, () => runScheduledIndexPull(env, deps));
  const publishPull = await isolatePull("publish_pull_failed", deps, () => runScheduledPublishPull(env, deps));
  return { outbox, pull, indexPull, publishPull };
}

/**
 * The log a pull loop is given: the tick's own, minus `no_work`. An empty queue is the normal answer
 * once per stage per minute, and a line for each would bury the ones that say something is wrong.
 */
function loopLog(deps: ScheduledDeps): (event: LoopEvent) => void {
  return (event) => {
    if (event.kind !== "no_work") deps.log?.(event);
  };
}

/**
 * Run one pull so that a throw becomes a fixed marker in the tick result, in the shape the outbox
 * dispatch uses. The error is dropped, not logged: its text can carry connection detail.
 */
async function isolatePull<T>(
  marker: "extract_pull_failed" | "index_pull_failed" | "publish_pull_failed",
  deps: ScheduledDeps,
  run: () => Promise<T | { skipped: string }>,
): Promise<T | { skipped: string }> {
  try {
    return await run();
  } catch {
    deps.log?.({ kind: "scheduled_skip", reason: marker });
    return { skipped: marker };
  }
}

export async function runScheduledCloudPull(
  env: ScheduledEnv,
  deps: ScheduledDeps = {},
): Promise<IterationOutcome[] | { skipped: string }> {
  const extractor = deps.extractor !== undefined ? deps.extractor : resolveCloudExtractor();
  if (extractor === null) {
    deps.log?.({ kind: "scheduled_skip", reason: "extractor_unwired" });
    return { skipped: "extractor_unwired" };
  }
  if (env.JOB_DB === undefined) {
    deps.log?.({ kind: "scheduled_skip", reason: "job_db_unbound" });
    return { skipped: "job_db_unbound" };
  }
  const jobApi = createJobApi({ binding: env.JOB_DB });
  if (jobApi === null) {
    deps.log?.({ kind: "scheduled_skip", reason: "job_db_unbound" });
    return { skipped: "job_db_unbound" };
  }

  const cloudDeps = createCloudWorkerDeps({
    env,
    jobApi,
    extractor,
    log: loopLog(deps),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });
  return runCloudWorkerPull(cloudDeps);
}

export async function runScheduledIndexPull(
  env: ScheduledEnv,
  deps: ScheduledDeps = {},
): Promise<IndexIterationOutcome[] | { skipped: string }> {
  const embed = deps.indexEmbed !== undefined ? deps.indexEmbed : resolveIndexEmbed(env);
  if (embed === null) {
    deps.log?.({ kind: "scheduled_skip", reason: "index_embed_unwired" });
    return { skipped: "index_embed_unwired" };
  }
  if (env.JOB_DB === undefined) {
    deps.log?.({ kind: "scheduled_skip", reason: "job_db_unbound" });
    return { skipped: "job_db_unbound" };
  }
  if (embed.routeOpen !== undefined && !(await embed.routeOpen())) {
    deps.log?.({ kind: "scheduled_skip", reason: "index_embed_route_closed" });
    return { skipped: "index_embed_route_closed" };
  }
  const jobApi = createIndexJobApi({ binding: env.JOB_DB });
  if (jobApi === null) {
    deps.log?.({ kind: "scheduled_skip", reason: "job_db_unbound" });
    return { skipped: "job_db_unbound" };
  }

  const chunker =
    deps.indexChunker !== undefined && deps.indexChunker !== null
      ? deps.indexChunker
      : createDefaultIndexChunker();

  const indexDeps = createIndexWorkerDeps({
    env,
    jobApi,
    chunker,
    embed,
    log: loopLog(deps),
  });
  return runIndexWorkerPull(indexDeps);
}

/**
 * Skeleton auto-publish: lease `publish` and call `publish_version_v1`. Idle when JOB_DB
 * or the worker token is missing, or when tests pass `publishJobApi: null`.
 */
export async function runScheduledPublishPull(
  env: ScheduledEnv,
  deps: ScheduledDeps = {},
): Promise<PublishIterationOutcome[] | { skipped: string }> {
  if (deps.publishJobApi === null) {
    deps.log?.({ kind: "scheduled_skip", reason: "publish_unwired" });
    return { skipped: "publish_unwired" };
  }
  if (env.JOB_DB === undefined && deps.publishJobApi === undefined) {
    deps.log?.({ kind: "scheduled_skip", reason: "job_db_unbound" });
    return { skipped: "job_db_unbound" };
  }
  const jobApi =
    deps.publishJobApi ??
    (env.JOB_DB !== undefined ? createPublishJobApi({ binding: env.JOB_DB }) : null);
  if (jobApi === null) {
    deps.log?.({ kind: "scheduled_skip", reason: "job_db_unbound" });
    return { skipped: "job_db_unbound" };
  }
  const token = env.TOI_WORKER_TOKEN;
  if (token === undefined || token.length === 0) {
    deps.log?.({ kind: "scheduled_skip", reason: "worker_token_missing" });
    return { skipped: "worker_token_missing" };
  }

  const publishDeps = createPublishWorkerDeps({
    env,
    jobApi,
    log: loopLog(deps),
  });
  return runPublishWorkerPull(publishDeps);
}
