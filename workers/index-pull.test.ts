import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IngestionJobPayload } from "@/contracts/ingestion-job";
import type { DataClass } from "@/contracts/data-class";
import type { BudgetLedgerExec } from "@/platform/budgets/meter";
import { createProductionPinnedEmbedder, type EmbedUnavailableReason } from "@/platform/gateway/embed";
import type { Chunk } from "@/platform/knowledge/chunker";

import { createPinnedIndexEmbed } from "./index-embed";
import {
  createIndexWorkerDeps,
  runIndexWorkerIteration,
  runIndexWorkerPull,
  type ArtifactRow,
  type ChunkWriteRow,
  type IndexChunkerPort,
  type IndexEmbedPort,
  type IndexEmbedUnavailableReason,
  type IndexJobApiPort,
  type IndexWorkerEvent,
  type LeasedEmbeddingIndex,
  type LeaseRow,
  type WriteChunksOutcome,
} from "./index-pull";

/**
 * T-113 index-stage consumer (lease → chunk → embed ports → write_chunks_v1).
 * Job API and embed/chunker ports are doubles; real Workers AI embed is OWNER staging.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const VERSION_ID = "44444444-4444-4444-8444-444444444444";
const INDEX_ID = "55555555-5555-4555-8555-555555555555";
const CHUNK_ID = "66666666-6666-4666-8666-666666666666";
const WORKER_TOKEN = "synthetic-index-credential-0001";

/** `job_api.max_attempts()` and the hold of `release_index_job_v1`. */
const MAX_ATTEMPTS = 5;
const HOLD_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
/** The holds of `job_api.release_index_job_v1` after the first to fourth booked failure (#703 E2). */
const BOOKED_FAILURE_HOLDS_MS = [15 * 60_000, HOUR_MS, 4 * HOUR_MS, 12 * HOUR_MS];
/** The most requests one batch is sent in one try (`MAX_BATCH_TRIES` in the gateway). */
const BATCH_TRIES = 3;

const LEAK_MARKERS = [WORKER_TOKEN, "http://", "https://", "eyJ"];

type FakeIndexJob = {
  jobId: string;
  organisationId: string;
  sourceVersionId: string;
  stage: "index";
  executor: "cloud_worker";
  parserGeneration: string;
  indexGeneration: number;
  dataClass: DataClass;
  status: "queued" | "held" | "leased" | "succeeded" | "cancelled" | "failed";
  leaseToken: string | null;
  fence: number;
  attempt: number;
  expiresAt: number;
  createdAt: number;
  lastError: string | null;
  artifacts: ArtifactRow[];
};

function queuedIndex(overrides: Partial<FakeIndexJob> = {}): FakeIndexJob {
  return {
    jobId: JOB_ID,
    organisationId: ORG,
    sourceVersionId: VERSION_ID,
    stage: "index",
    executor: "cloud_worker",
    parserGeneration: "v1",
    indexGeneration: 1,
    dataClass: "internal",
    status: "queued",
    leaseToken: null,
    fence: 0,
    attempt: 0,
    expiresAt: 0,
    createdAt: 0,
    lastError: null,
    artifacts: [
      {
        artifactIndex: 0,
        bodyText: "Synthetic heading\n\nTrace spacing a quarter metre on page one.",
        locator: { page: 1 },
      },
    ],
    ...overrides,
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

class FakeIndexJobApi implements IndexJobApiPort {
  calls: string[] = [];
  presentedDigests: string[] = [];
  written: ChunkWriteRow[][] = [];
  writeArgs: { embeddingIndexId: string | null }[] = [];
  credentialRevoked = false;
  clock: () => number = () => Date.now();

  constructor(readonly jobs: FakeIndexJob[] = [queuedIndex()]) {}

  async lease(args: { credential: string; stage: "index"; leaseSeconds: number }) {
    this.calls.push("lease");
    if (!(await this.credentialMatches(args.credential))) return null;
    if (args.stage !== "index" || args.leaseSeconds < 60 || args.leaseSeconds > 1800) return null;
    // The SQL's order: a released job queues from the end of its hold, any other from its creation.
    const availableAt = (job: FakeIndexJob) => (job.status === "held" ? job.expiresAt : job.createdAt);
    const [row] = this.jobs.filter(
      (job) =>
        job.status === "queued" ||
        ((job.status === "leased" || job.status === "held") && job.expiresAt <= this.clock()),
    ).sort((a, b) => availableAt(a) - availableAt(b));
    if (!row) return null;
    row.status = "leased";
    row.attempt += 1;
    row.fence += 1;
    row.leaseToken = `synthetic-index-lease-${String(row.fence).padStart(2, "0")}`;
    row.expiresAt = this.clock() + args.leaseSeconds * 1000;
    return {
      jobId: row.jobId,
      organisationId: row.organisationId,
      sourceVersionId: row.sourceVersionId,
      stage: row.stage,
      executor: row.executor,
      parserGeneration: row.parserGeneration,
      indexGeneration: row.indexGeneration,
      dataClass: row.dataClass,
      leaseToken: row.leaseToken,
      fence: row.fence,
      attempt: row.attempt,
    } satisfies LeaseRow;
  }

  async renew(args: {
    credential: string;
    jobId: string;
    leaseToken: string;
    fence: number;
    leaseSeconds: number;
  }) {
    this.calls.push("renew");
    const row = await this.present(args.credential);
    if (!row || !this.holds(row, args)) return { outcome: "refused" as const };
    row.expiresAt = this.clock() + args.leaseSeconds * 1000;
    return { outcome: "renewed" as const, expiresAt: new Date(row.expiresAt).toISOString(), fence: row.fence };
  }

  async abort(args: {
    credential: string;
    jobId: string;
    leaseToken: string;
    fence: number;
    reason: string;
  }) {
    this.calls.push("abort");
    const row = await this.present(args.credential);
    if (!row || !this.holds(row, args)) return { outcome: "refused" as const };
    row.status = "cancelled";
    row.lastError = args.reason;
    row.leaseToken = null;
    row.expiresAt = 0;
    return { outcome: "aborted" as const };
  }

  async release(args: {
    credential: string;
    jobId: string;
    leaseToken: string;
    fence: number;
    reason: string;
  }) {
    this.calls.push("release");
    if (!(await this.credentialMatches(args.credential))) return { outcome: "refused" as const };
    const row = this.jobs.find((job) => this.holds(job, args));
    if (!row) return { outcome: "refused" as const };
    row.leaseToken = null;
    const unpaid = args.reason === "embedding_route_unavailable" || args.reason === "embedding_budget_refused";
    if (!unpaid && row.attempt > MAX_ATTEMPTS) {
      row.status = "failed";
      row.lastError = "retries_exhausted";
      return { outcome: "failed" as const };
    }
    // Held like the SQL does it: queued again, but not leaseable until the hold runs out.
    row.status = "held";
    // As the SQL: a fresh row has attempt 1 and a lease adds one, so the try number is attempt - 1.
    row.expiresAt =
      this.clock() +
      (args.reason === "embedding_provider_error"
        ? (BOOKED_FAILURE_HOLDS_MS[row.attempt - 2] ?? 12 * HOUR_MS)
        : args.reason === "embedding_budget_refused"
          ? HOUR_MS
          : HOLD_MS);
    row.lastError = args.reason;
    if (unpaid) row.attempt -= 1;
    return { outcome: "released" as const };
  }

  async artifactsForLease(args: {
    credential: string;
    jobId: string;
    leaseToken: string;
    fence: number;
  }) {
    this.calls.push("artifactsForLease");
    const row = await this.present(args.credential);
    if (!row || !this.holds(row, args)) return { found: false as const };
    return { found: true as const, artifacts: row.artifacts };
  }

  async writeChunks(args: {
    credential: string;
    jobId: string;
    leaseToken: string;
    fence: number;
    sourceVersionId: string;
    indexGeneration: number;
    embeddingIndexId: string | null;
    chunks: readonly ChunkWriteRow[];
  }): Promise<WriteChunksOutcome> {
    this.calls.push("writeChunks");
    const row = await this.present(args.credential);
    if (!row) return { outcome: "refused" };
    if (
      !this.holds(row, args) ||
      row.sourceVersionId !== args.sourceVersionId ||
      row.indexGeneration !== args.indexGeneration
    ) {
      if (row.status === "succeeded") {
        return { outcome: "already_completed", chunkCount: this.written.flat().length, vectorCount: 0 };
      }
      return { outcome: "refused" };
    }
    row.status = "succeeded";
    row.leaseToken = null;
    row.expiresAt = 0;
    this.written.push([...args.chunks]);
    this.writeArgs.push({ embeddingIndexId: args.embeddingIndexId });
    const vectorCount = args.chunks.filter((c) => c.embedding !== undefined).length;
    return {
      outcome: "completed",
      chunkCount: args.chunks.length,
      vectorCount,
      eventId: "77777777-7777-4777-8777-777777777777",
    };
  }

  private async credentialMatches(credential: string): Promise<boolean> {
    this.presentedDigests.push(await sha256Hex(credential));
    return credential === WORKER_TOKEN && !this.credentialRevoked;
  }

  private async present(credential: string): Promise<FakeIndexJob | null> {
    if (!(await this.credentialMatches(credential))) return null;
    return this.jobs.find((job) => job.status === "leased") ?? this.jobs[0] ?? null;
  }

  private holds(
    row: FakeIndexJob,
    args: { jobId: string; leaseToken: string; fence: number },
  ): boolean {
    return (
      row.jobId === args.jobId &&
      row.leaseToken !== null &&
      row.leaseToken === args.leaseToken &&
      row.fence === args.fence &&
      row.status === "leased" &&
      row.expiresAt > this.clock()
    );
  }
}

const ONE_CHUNK: Chunk = {
  chunkId: CHUNK_ID,
  ordinal: 0,
  text: "Synthetic heading\n\nTrace spacing a quarter metre on page one.",
  headings: ["Synthetic heading"],
  dataClass: "internal",
  page: 1,
};

function chunkerReturning(chunks: readonly Chunk[]): IndexChunkerPort {
  return {
    async chunk() {
      return [...chunks];
    },
  };
}

function embedReturning(
  result: Awaited<ReturnType<IndexEmbedPort["embed"]>>,
): IndexEmbedPort {
  return { embed: async () => result };
}

function assertNoLeaks(events: IndexWorkerEvent[]) {
  const blob = JSON.stringify(events);
  for (const marker of LEAK_MARKERS) {
    expect(blob.includes(marker), `event log must not contain ${marker}`).toBe(false);
  }
}

describe("workers/index-pull.ts — index-stage consumer (T-113)", () => {
  it("fails closed with no credential and never dials the job API", async () => {
    const jobApi = new FakeIndexJobApi();
    const events: IndexWorkerEvent[] = [];
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => undefined,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
        log: (e) => events.push(e),
      }),
    );
    expect(outcome).toEqual({ action: "credential_missing" });
    expect(jobApi.calls).toEqual([]);
    assertNoLeaks(events);
  });

  it("reports no_work when the index queue is empty", async () => {
    const jobApi = new FakeIndexJobApi([]);
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(outcome).toEqual({ action: "no_work" });
    expect(jobApi.calls).toEqual(["lease"]);
  });

  it("leases stage=index, validates the contract payload, and writes chunks via writeChunks", async () => {
    const jobApi = new FakeIndexJobApi();
    const events: IndexWorkerEvent[] = [];
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({
          outcome: "embedded",
          embeddingIndexId: INDEX_ID,
          vectors: new Map([[CHUNK_ID, Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0.001))]]),
        }),
        log: (e) => events.push(e),
      }),
    );
    expect(outcome).toEqual({ action: "completed", chunkCount: 1, vectorCount: 1 });
    expect(jobApi.calls).toEqual(["lease", "artifactsForLease", "renew", "writeChunks"]);
    expect(jobApi.writeArgs[0]?.embeddingIndexId).toBe(INDEX_ID);
    expect(jobApi.written[0]?.[0]?.chunkId).toBe(CHUNK_ID);
    expect(jobApi.written[0]?.[0]?.embedding).toHaveLength(8);
    expect(jobApi.presentedDigests[0]).toBe(await sha256Hex(WORKER_TOKEN));
    const leased = events.find((e) => e.kind === "leased");
    expect(leased?.kind).toBe("leased");
    if (leased?.kind === "leased") {
      const parsed = IngestionJobPayload.safeParse({
        jobId: leased.jobId,
        organisationId: ORG,
        sourceVersionId: VERSION_ID,
        stage: "index",
        executor: "cloud_worker",
        dataClass: "internal",
        parserGeneration: "v1",
        indexGeneration: 1,
        attempt: 1,
        leaseToken: "synthetic-index-lease-01",
        issuedAt: new Date().toISOString(),
      });
      expect(parsed.success).toBe(true);
    }
    assertNoLeaks(events);
  });

  it("writes lexical-only when the embed port says no cleared index (embeddingIndexId null)", async () => {
    const jobApi = new FakeIndexJobApi();
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(outcome).toEqual({ action: "completed", chunkCount: 1, vectorCount: 0 });
    expect(jobApi.writeArgs[0]?.embeddingIndexId).toBeNull();
    expect(jobApi.written[0]?.[0]?.embedding).toBeUndefined();
  });

  it("writes a chunk's section and table locator, and its hidden mark (#463), next to its headings (F12)", async () => {
    const jobApi = new FakeIndexJobApi();
    const docx: Chunk = { ...ONE_CHUNK, page: undefined, section: "Scope > Rebar" };
    const xlsx: Chunk = {
      ...ONE_CHUNK,
      ordinal: 1,
      chunkId: "99999999-9999-4999-8999-999999999999",
      headings: [],
      page: undefined,
      table: "Sheet1!B3 under header Depth",
      hidden: true,
    };
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([docx, xlsx]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(outcome).toEqual({ action: "completed", chunkCount: 2, vectorCount: 0 });
    expect(jobApi.written[0]?.map((row) => row.locator)).toEqual([
      { section: "Scope > Rebar", headings: ["Synthetic heading"] },
      { table: "Sheet1!B3 under header Depth", hidden: true },
    ]);
  });

  it("returns the job to the queue and never writes when the embed route is down (#552)", async () => {
    const jobApi = new FakeIndexJobApi();
    const embed = vi.fn(async () => ({ outcome: "route_unavailable" as const }));
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: { embed },
      }),
    );
    expect(outcome).toEqual({ action: "released", tryNext: false });
    expect(jobApi.calls).not.toContain("abort");
    expect(jobApi.calls).not.toContain("writeChunks");
    expect(jobApi.jobs[0]).toMatchObject({ status: "held", attempt: 0, lastError: "embedding_route_unavailable" });
    expect(embed).toHaveBeenCalledOnce();
  });

  it("hands the embed port the lease it must read the index under", async () => {
    const jobApi = new FakeIndexJobApi();
    const embed = vi.fn(async () => ({ outcome: "lexical_only" as const, reason: "index_not_active" as const }));
    await runIndexWorkerIteration(
      createIndexWorkerDeps({ jobApi, credential: () => WORKER_TOKEN, chunker: chunkerReturning([ONE_CHUNK]), embed: { embed } }),
    );
    expect(embed).toHaveBeenCalledWith(
      expect.objectContaining({
        lease: { credential: WORKER_TOKEN, jobId: JOB_ID, leaseToken: "synthetic-index-lease-01", fence: 1 },
      }),
    );
  });

  it.each([
    ["embedded", { outcome: "embedded", embeddingIndexId: INDEX_ID, vectors: new Map([[CHUNK_ID, [1]]]), dataClass: "client_confidential" }],
    ["lexical-only", { outcome: "lexical_only", reason: "class_not_cleared_for_index", dataClass: "client_confidential" }],
  ] as const)("writes %s chunks under the class the version was raised to", async (_name, answer) => {
    const jobApi = new FakeIndexJobApi();
    await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: { embed: async () => answer },
      }),
    );
    // write_chunks_v1 refuses a chunk below the version's class, and that refusal ends the job.
    expect(jobApi.written[0]?.map((row) => row.dataClass)).toEqual(["client_confidential"]);
  });

  it.each(["clearance_refused", "quality_failed"] as const)(
    "ends the job as %s when the document cannot be embedded, and writes nothing",
    async (reason) => {
      const jobApi = new FakeIndexJobApi();
      const outcome = await runIndexWorkerIteration(
        createIndexWorkerDeps({
          jobApi,
          credential: () => WORKER_TOKEN,
          chunker: chunkerReturning([ONE_CHUNK]),
          embed: { embed: async () => ({ outcome: "refused", reason }) },
        }),
      );
      expect(outcome).toEqual({ action: "aborted", reason });
      expect(jobApi.calls).not.toContain("writeChunks");
    },
  );

  it("treats a refused index read like a refused artifact read: lost lease, or a gone object", async () => {
    for (const lost of [true, false]) {
      const jobApi = new FakeIndexJobApi();
      const outcome = await runIndexWorkerIteration(
        createIndexWorkerDeps({
          jobApi,
          credential: () => WORKER_TOKEN,
          chunker: chunkerReturning([ONE_CHUNK]),
          embed: {
            embed: async () => {
              if (lost) jobApi.credentialRevoked = true;
              return { outcome: "lease_refused" };
            },
          },
        }),
      );
      expect(outcome).toEqual(lost ? { action: "lease_lost" } : { action: "aborted", reason: "object_missing" });
      expect(jobApi.calls).not.toContain("writeChunks");
    }
  });

  it("stops the pull after an outage, so the jobs behind it stay queued, and names the reason", async () => {
    const jobApi = new FakeIndexJobApi([queuedIndex(), queuedIndex({ jobId: "34444444-4444-4444-8444-444444444444" })]);
    const log = vi.fn();
    const outcomes = await runIndexWorkerPull(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: { embed: async () => ({ outcome: "route_unavailable", reason: "server_error" }) },
        log,
      }),
    );
    expect(outcomes).toEqual([{ action: "released", tryNext: false }]);
    expect(jobApi.jobs[1]?.status).toBe("queued");
    expect(log).toHaveBeenCalledWith({ kind: "embed_unavailable", jobId: JOB_ID, reason: "server_error" });
    expect(log).toHaveBeenCalledWith({ kind: "released", jobId: JOB_ID });
  });

  it.each(["budget_refused", "no_adapter", "index_route_mismatch", "index_not_active", "index_generation_mismatch", "index_ambiguous"] as const)(
    "goes on to the next job when only this organisation is held up (%s), and gives the attempt back",
    async (reason) => {
      const jobApi = new FakeIndexJobApi([queuedIndex(), queuedIndex({ jobId: "34444444-4444-4444-8444-444444444444" })]);
      const embed = vi
        .fn<IndexEmbedPort["embed"]>()
        .mockResolvedValueOnce({ outcome: "route_unavailable", reason })
        .mockResolvedValueOnce({ outcome: "lexical_only", reason: "index_not_active" });
      const outcomes = await runIndexWorkerPull(
        createIndexWorkerDeps({ jobApi, credential: () => WORKER_TOKEN, chunker: chunkerReturning([ONE_CHUNK]), embed: { embed } }),
      );
      expect(outcomes.map((o) => o.action)).toEqual(["released", "completed", "no_work"]);
      expect(jobApi.jobs.map((job) => job.status)).toEqual(["held", "succeeded"]);
      expect(jobApi.jobs[0]).toMatchObject({
        attempt: 0,
        lastError: reason === "budget_refused" ? "embedding_budget_refused" : "embedding_route_unavailable",
      });
    },
  );

  it("a document over the budget never fails, and is indexed once the limit is raised (#819)", async () => {
    const jobApi = new FakeIndexJobApi([queuedIndex({ attempt: 1 })]);
    let now = 1_000_000;
    jobApi.clock = () => now;
    let raised = false;
    const pull = () =>
      runIndexWorkerPull(
        createIndexWorkerDeps({
          jobApi,
          credential: () => WORKER_TOKEN,
          chunker: chunkerReturning([ONE_CHUNK]),
          embed: {
            embed: async () =>
              raised
                ? { outcome: "lexical_only", reason: "index_not_active" }
                : { outcome: "route_unavailable", reason: "budget_refused", booked: false },
          },
        }),
      );
    for (let tries = 0; tries < MAX_ATTEMPTS * 2; tries += 1) {
      expect((await pull()).map((o) => o.action)).toEqual(["released", "no_work"]);
      expect(jobApi.jobs[0]).toMatchObject({ status: "held", attempt: 1, expiresAt: now + HOUR_MS });
      now += HOUR_MS;
    }
    raised = true;
    expect((await pull()).map((o) => o.action)).toEqual(["completed", "no_work"]);
  });

  it.each<[EmbedUnavailableReason, boolean]>([
    ["switched_off", true],
    ["provider_switch_unreadable", true],
    ["connection", true],
    ["rate_limited", true],
    ["server_error", true],
    ["provider_denied", true],
    ["route_not_found", true],
    ["budget_unavailable", true],
    ["request_rejected", false],
    ["invalid_output", false],
    ["timeout", false],
  ])("%s gives the attempt back: %s; only an outage stops the pull", async (reason, outage) => {
    const jobApi = new FakeIndexJobApi([
      queuedIndex({ attempt: 1 }),
      queuedIndex({ jobId: "34444444-4444-4444-8444-444444444444" }),
    ]);
    const embed = vi
      .fn<IndexEmbedPort["embed"]>()
      .mockResolvedValueOnce({ outcome: "route_unavailable", reason })
      .mockResolvedValueOnce({ outcome: "lexical_only", reason: "index_not_active" });
    const outcomes = await runIndexWorkerPull(
      createIndexWorkerDeps({ jobApi, credential: () => WORKER_TOKEN, chunker: chunkerReturning([ONE_CHUNK]), embed: { embed } }),
    );
    expect(jobApi.jobs[0]).toMatchObject({
      status: "held",
      attempt: outage ? 1 : 2,
      lastError: outage ? "embedding_route_unavailable" : "embedding_failed",
    });
    expect(outcomes.map((o) => o.action)).toEqual(outage ? ["released"] : ["released", "completed", "no_work"]);
  });

  it.each<[IndexEmbedUnavailableReason, boolean]>([
    ["server_error", false],
    ["connection", false],
    ["rate_limited", false],
    ["switched_off", false],
    ["provider_denied", false],
    ["budget_unavailable", false],
    ["budget_refused", true],
    ["index_generation_mismatch", true],
  ])("%s after spend was booked uses the attempt and waits longer (#703 E2); the pull goes on: %s", async (reason, goesOn) => {
    const jobApi = new FakeIndexJobApi([
      queuedIndex({ attempt: 1 }),
      queuedIndex({ jobId: "34444444-4444-4444-8444-444444444444" }),
    ]);
    const now = 1_000_000;
    jobApi.clock = () => now;
    const embed = vi
      .fn<IndexEmbedPort["embed"]>()
      .mockResolvedValueOnce({ outcome: "route_unavailable", reason, booked: true })
      .mockResolvedValueOnce({ outcome: "lexical_only", reason: "index_not_active" });
    const outcomes = await runIndexWorkerPull(
      createIndexWorkerDeps({ jobApi, credential: () => WORKER_TOKEN, chunker: chunkerReturning([ONE_CHUNK]), embed: { embed } }),
    );
    expect(jobApi.jobs[0]).toMatchObject({
      status: "held",
      attempt: 2,
      lastError: "embedding_provider_error",
      expiresAt: now + 15 * 60_000,
    });
    expect(outcomes.map((o) => o.action)).toEqual(goesOn ? ["released", "completed", "no_work"] : ["released"]);
  });

  it("a failure of the document itself keeps its own reason when spend was booked", async () => {
    const jobApi = new FakeIndexJobApi([queuedIndex({ attempt: 1 })]);
    await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: { embed: async () => ({ outcome: "route_unavailable", reason: "timeout", booked: true }) },
      }),
    );
    expect(jobApi.jobs[0]).toMatchObject({ status: "held", attempt: 2, lastError: "embedding_failed" });
  });

  it("the last allowed try of a booked failure ends the job, and the pull stops as for any outage", async () => {
    const jobApi = new FakeIndexJobApi([queuedIndex({ attempt: MAX_ATTEMPTS })]);
    const log = vi.fn();
    const outcomes = await runIndexWorkerPull(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: { embed: async () => ({ outcome: "route_unavailable", reason: "server_error", booked: true }) },
        log,
      }),
    );
    expect(outcomes).toEqual([{ action: "failed", tryNext: false }]);
    expect(jobApi.jobs[0]).toMatchObject({ status: "failed", lastError: "retries_exhausted" });
    expect(log).toHaveBeenCalledWith({ kind: "failed", jobId: JOB_ID });
  });

  it("reports a job whose last attempt is used up as failed, and goes on to the next", async () => {
    const jobApi = new FakeIndexJobApi([
      queuedIndex({ attempt: MAX_ATTEMPTS }),
      queuedIndex({ jobId: "34444444-4444-4444-8444-444444444444" }),
    ]);
    const embed = vi
      .fn<IndexEmbedPort["embed"]>()
      .mockResolvedValueOnce({ outcome: "route_unavailable", reason: "timeout" })
      .mockResolvedValueOnce({ outcome: "lexical_only", reason: "index_not_active" });
    const outcomes = await runIndexWorkerPull(
      createIndexWorkerDeps({ jobApi, credential: () => WORKER_TOKEN, chunker: chunkerReturning([ONE_CHUNK]), embed: { embed } }),
    );
    expect(outcomes.map((o) => o.action)).toEqual(["failed", "completed", "no_work"]);
    expect(jobApi.jobs[0]).toMatchObject({ status: "failed", lastError: "retries_exhausted" });
  });

  describe("a document the provider always fails, over the real embedder (#694 B1)", () => {
    const POISON = "POISON";
    const TICKS = 60;

    // The gateway waits between retries; only its timers are faked, and the queue has its own clock.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    async function skippingWaits(work: Promise<unknown>) {
      let settled = false;
      void work.finally(() => (settled = true)).catch(() => undefined);
      while (!settled) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await work;
    }

    const openLedger = (): BudgetLedgerExec => ({
      reserve: async (args) => args.attemptId,
      reconcile: async () => undefined,
    });

    /** One pull a minute, as the cron does, with `bad` failing documents queued before a healthy one. */
    async function runTicks(
      bad: number,
      badReply: () => Response | Promise<Response>,
      badGeneration = 1,
      ledger = openLedger(),
      more: { ticks?: number; otherJobs?: FakeIndexJob[] } = {},
    ) {
      const leasedAt = new Map<string, number[]>();
      let tick = 1;
      const jobs = Array.from({ length: bad + 1 }, (_, i) =>
        queuedIndex({
          jobId: `33333333-3333-4333-8333-3333333333${String(i).padStart(2, "0")}`,
          attempt: 1,
          indexGeneration: i < bad ? badGeneration : 1,
          artifacts: [{ artifactIndex: 0, bodyText: i < bad ? POISON : "healthy synthetic text" }],
        }),
      );
      const jobApi = new FakeIndexJobApi([...jobs, ...(more.otherJobs ?? [])]);
      let now = Date.now();
      jobApi.clock = () => now;
      const badCalls = vi.fn(badReply);
      const embedder = createProductionPinnedEmbedder(
        {
          CONFIG_DB: { connectionString: "postgres://synthetic" },
          BUDGET_DB: { connectionString: "postgres://synthetic" },
          TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
          TOI_WORKERS_AI_TOKEN: "synthetic-token",
        },
        {
          providerSwitches: { states: async (keys) => new Map(keys.map((key) => [key, "on"])) },
          ledger,
          fetchImpl: async (_url, init) =>
            String(init?.body).includes(POISON)
              ? badCalls()
              : Response.json({ success: true, result: { data: [Array.from({ length: 1024 }, () => 0.5)] } }),
        },
      );
      const log = vi.fn((event: IndexWorkerEvent) => {
        if (event.kind === "leased") leasedAt.set(event.jobId, [...(leasedAt.get(event.jobId) ?? []), tick]);
      });
      const deps = createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: { chunk: async (input) => [{ ...ONE_CHUNK, text: input.artifacts[0]?.bodyText ?? "" }] },
        embed: createPinnedIndexEmbed({
          jobApi: {
            embeddingIndexesForLease: async () => ({
              found: true,
              dataClass: "internal",
              indexes: [
                {
                  id: INDEX_ID,
                  indexKey: "corpus",
                  providerKey: "workers_ai",
                  model: "@cf/baai/bge-m3",
                  dimensions: 1024,
                  metric: "cosine",
                  generation: 1,
                  status: "active",
                  clearedFor: ["public", "internal"],
                },
              ],
            }),
          },
          embedder: embedder!,
        }),
        log,
        now: () => now,
      });
      let healthyDoneAt: number | null = null;
      for (; tick <= (more.ticks ?? TICKS); tick += 1) {
        await skippingWaits(runIndexWorkerPull(deps));
        if (healthyDoneAt === null && jobs[bad]?.status === "succeeded") healthyDoneAt = tick;
        now += 60_000;
      }
      return { jobs, badCalls, healthyDoneAt, log, leasedAt, allJobs: jobApi.jobs };
    }
    const unprocessable = () => new Response("", { status: 422 });
    const zeroVector = () =>
      Response.json({ success: true, result: { data: [Array.from({ length: 1024 }, () => 0)] } });

    it.each([
      ["422", unprocessable],
      ["invalid_output", zeroVector],
    ])("a repeating %s ends after a bounded number of tries", async (_name, reply) => {
      const { jobs, badCalls, log } = await runTicks(1, reply);
      expect(jobs[0]).toMatchObject({ status: "failed", lastError: "retries_exhausted" });
      expect(badCalls).toHaveBeenCalledTimes(MAX_ATTEMPTS);
      expect(log).toHaveBeenCalledWith({ kind: "failed", jobId: jobs[0]?.jobId });
    });

    it("a healthy job behind six of them is indexed, soon", async () => {
      const { jobs, badCalls, healthyDoneAt } = await runTicks(6, unprocessable);
      expect(healthyDoneAt).toBe(2);
      expect(jobs.map((job) => job.status)).toEqual([...Array.from({ length: 6 }, () => "failed"), "succeeded"]);
      expect(badCalls).toHaveBeenCalledTimes(6 * MAX_ATTEMPTS);
    });

    it("a healthy job behind 6 documents that always get 503 is indexed", async () => {
      const { jobs, healthyDoneAt } = await runTicks(6, () => new Response("", { status: 503 }));
      expect(healthyDoneAt).toBe(7);
      expect(jobs.slice(0, 6).map((job) => job.lastError)).toEqual(
        Array.from({ length: 6 }, () => "embedding_provider_error"),
      );
    });

    // #703 E2 (owner, 2026-12-22). 18 hours of one-minute pulls: the four holds add up to 17 h 15 min.
    describe.each<[string, () => Response | Promise<Response>]>([
      ["always gets 503", () => new Response("", { status: 503 })],
      ["always has its connection cut", () => Promise.reject(new TypeError("synthetic"))],
    ])("a document that %s", (_name, reply) => {
      const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
      const OTHER_JOB = "44444444-4444-4444-8444-444444444444";

      async function run() {
        const sizes = new Map<string, { organisationId: string; runId: string; units: number }>();
        const booked = new Map<string, number>();
        const ledger: BudgetLedgerExec = {
          reserve: async (args) => {
            sizes.set(args.attemptId, { organisationId: args.organisationId, runId: args.runId, units: args.maxInputUnits });
            return args.attemptId;
          },
          reconcile: async (args) => {
            const size = sizes.get(args.attemptId);
            if (size === undefined) throw new Error("closed a reservation that was never made");
            if (args.outcome === "released") return;
            const key = `${size.organisationId}/${size.runId}`;
            booked.set(key, (booked.get(key) ?? 0) + size.units);
          },
        };
        const otherJobs = [
          queuedIndex({
            jobId: OTHER_JOB,
            organisationId: OTHER_ORG,
            attempt: 1,
            createdAt: 1,
            artifacts: [{ artifactIndex: 0, bodyText: "healthy synthetic text" }],
          }),
        ];
        const ran = await runTicks(1, reply, 1, ledger, { ticks: 18 * 60, otherJobs });
        return { ...ran, sizes, booked };
      }

      it("waits longer after each try, and ends at the cap", async () => {
        const { jobs, leasedAt, badCalls, log } = await run();
        // Tried at 0 min, then after 15 min, 1 h, 4 h and 12 h.
        expect(leasedAt.get(jobs[0]!.jobId)).toEqual([1, 16, 76, 316, 1036]);
        expect(jobs[0]).toMatchObject({ status: "failed", lastError: "retries_exhausted" });
        expect(badCalls).toHaveBeenCalledTimes(MAX_ATTEMPTS * BATCH_TRIES);
        expect(log).toHaveBeenCalledWith({ kind: "failed", jobId: jobs[0]!.jobId });
      });

      it("books no more than the stated figure: 15 times what the document costs once", async () => {
        const { jobs, sizes, booked } = await run();
        const once = [...sizes.values()].find((size) => size.runId === jobs[0]!.jobId)!.units;
        const total = booked.get(`${ORG}/${jobs[0]!.jobId}`);
        expect(total).toBe(MAX_ATTEMPTS * BATCH_TRIES * once);
        // Nothing of it is booked to another company.
        expect([...booked.keys()].filter((key) => key.startsWith(OTHER_ORG))).toEqual([`${OTHER_ORG}/${OTHER_JOB}`]);
      });

      it("holds up neither another document nor another company", async () => {
        const { healthyDoneAt, allJobs, leasedAt } = await run();
        expect(healthyDoneAt).toBe(2);
        expect(allJobs.map((job) => job.status)).toEqual(["failed", "succeeded", "succeeded"]);
        expect(leasedAt.get(OTHER_JOB)).toEqual([2]);
      });
    });

    it("a healthy job behind 24 jobs at another index generation is indexed", async () => {
      const { badCalls, healthyDoneAt } = await runTicks(24, unprocessable, 2);
      expect(healthyDoneAt).toBe(7);
      expect(badCalls).not.toHaveBeenCalled();
    });

    it("a document the budget refuses waits without using attempts, is never sent, and holds nobody up", async () => {
      const ledger = openLedger();
      const refused = vi.fn();
      ledger.reserve = async (args) => {
        if (args.runId.endsWith("00")) {
          refused();
          throw Object.assign(new Error("synthetic ceiling"), { code: "P0001" });
        }
        return args.attemptId;
      };
      const { jobs, badCalls, healthyDoneAt } = await runTicks(1, unprocessable, 1, ledger, {
        ticks: 60 * (MAX_ATTEMPTS + 2),
      });
      expect(healthyDoneAt).toBe(1);
      // Asked once an hour (#819), and more often than the attempts would allow.
      expect(refused).toHaveBeenCalledTimes(MAX_ATTEMPTS + 2);
      expect(badCalls).not.toHaveBeenCalled();
      expect(jobs[0]).toMatchObject({ attempt: 1, lastError: "embedding_budget_refused" });
      expect(jobs[0]?.status).not.toBe("failed");
    });

    it("an outage as long as that fails nothing", async () => {
      const { jobs } = await runTicks(1, () => new Response("", { status: 401 }));
      expect(jobs[0]).toMatchObject({ attempt: 1, lastError: "embedding_route_unavailable" });
      expect(jobs[0]?.status).not.toBe("failed");
    });
  });

  it("reports a lost lease when the release is refused", async () => {
    const jobApi = new FakeIndexJobApi();
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: {
          embed: async () => {
            jobApi.credentialRevoked = true;
            return { outcome: "route_unavailable", reason: "timeout" };
          },
        },
      }),
    );
    expect(outcome).toEqual({ action: "lease_lost" });
  });

  it("aborts quality_failed when the chunker yields an empty set", async () => {
    const jobApi = new FakeIndexJobApi();
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(outcome).toEqual({ action: "aborted", reason: "quality_failed" });
    expect(jobApi.calls).not.toContain("writeChunks");
  });

  it("aborts when artifacts_for_lease refuses on a live lease", async () => {
    const jobApi = new FakeIndexJobApi([queuedIndex({ artifacts: [] })]);
    const original = jobApi.artifactsForLease.bind(jobApi);
    jobApi.artifactsForLease = async (args) => {
      await original(args);
      return { found: false };
    };
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(outcome).toEqual({ action: "aborted", reason: "object_missing" });
  });

  it("ends a chunk write the database cannot store as quality_failed instead of retrying (audit 2026-12-21)", async () => {
    const jobApi = new FakeIndexJobApi();
    const events: IndexWorkerEvent[] = [];
    jobApi.writeChunks = async () => {
      jobApi.calls.push("writeChunks");
      return { outcome: "rejected" };
    };
    const outcome = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
        log: (event) => events.push(event),
      }),
    );
    expect(outcome).toEqual({ action: "aborted", reason: "quality_failed" });
    expect(jobApi.calls.filter((call) => call === "abort")).toEqual(["abort"]);
    expect(jobApi.jobs[0]!.lastError).toBe("quality_failed");
    expect(events).toContainEqual({ kind: "content_rejected", jobId: JOB_ID, call: "writeChunks" });
    assertNoLeaks(events);
  });

  /** #941: the production embed port over a version whose class a reviewer raises during the first embedding call. */
  describe("a class raise during embedding", () => {
    const INDEX: LeasedEmbeddingIndex = {
      id: INDEX_ID,
      indexKey: "corpus",
      providerKey: "workers_ai",
      model: "@cf/baai/bge-m3",
      dimensions: 3,
      metric: "cosine",
      generation: 1,
      status: "active",
      clearedFor: ["public", "internal"],
    };

    function raisedDuringEmbedding(clearedFor: DataClass[], attempt = 1) {
      let now = Date.parse("2026-12-25T00:00:00Z");
      let versionClass: DataClass = "public";
      const jobApi = new FakeIndexJobApi([queuedIndex({ dataClass: "public", attempt })]);
      jobApi.clock = () => now;
      const write = jobApi.writeChunks.bind(jobApi);
      // As write_chunks_v1: chunks below the raised class are refused and the lease stays as it is.
      jobApi.writeChunks = async (args) => {
        if (args.chunks.every((chunk) => chunk.dataClass === versionClass)) return write(args);
        jobApi.calls.push("writeChunks");
        return { outcome: "class_raised" };
      };
      const sentAt: DataClass[] = [];
      const events: IndexWorkerEvent[] = [];
      const deps = createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([{ ...ONE_CHUNK, dataClass: "public" }]),
        embed: createPinnedIndexEmbed({
          jobApi: {
            embeddingIndexesForLease: async () => ({
              found: true,
              dataClass: versionClass,
              indexes: [{ ...INDEX, clearedFor }],
            }),
          },
          embedder: {
            routeOpen: async () => true,
            embed: async ({ chunks }) => {
              sentAt.push(...chunks.map((chunk) => chunk.dataClass));
              versionClass = "internal";
              return { outcome: "embedded", vectors: new Map([[CHUNK_ID, [1, 0, 0]]]), lexicalOnly: [] };
            },
          },
        }),
        log: (event) => events.push(event),
        now: () => now,
      });
      const passHold = () => {
        now += HOLD_MS;
      };
      return { jobApi, deps, events, sentAt, passHold };
    }

    it("releases the job, and the next try indexes the document at the new class", async () => {
      const { jobApi, deps, events, sentAt, passHold } = raisedDuringEmbedding(["public", "internal"]);
      expect(await runIndexWorkerPull(deps)).toEqual([{ action: "released", tryNext: true }, { action: "no_work" }]);
      expect(jobApi.jobs[0]).toMatchObject({ status: "held", attempt: 2, lastError: "class_raised" });
      expect(jobApi.written).toEqual([]);
      expect(events).toContainEqual({ kind: "class_raised", jobId: JOB_ID });

      passHold();
      expect(await runIndexWorkerIteration(deps)).toEqual({ action: "completed", chunkCount: 1, vectorCount: 1 });
      expect(jobApi.written.flat().map((row) => row.dataClass)).toEqual(["internal"]);
      expect(sentAt).toEqual(["public", "internal"]);
      expect(jobApi.calls).not.toContain("abort");
      assertNoLeaks(events);
    });

    it("sends nothing more and stores no vector when the new class may not be embedded", async () => {
      const { jobApi, deps, sentAt, passHold } = raisedDuringEmbedding(["public"]);
      await runIndexWorkerIteration(deps);
      passHold();
      expect(await runIndexWorkerIteration(deps)).toEqual({ action: "completed", chunkCount: 1, vectorCount: 0 });
      expect(jobApi.writeArgs).toEqual([{ embeddingIndexId: null }]);
      expect(jobApi.written.flat().map((row) => [row.dataClass, row.embedding])).toEqual([["internal", undefined]]);
      expect(sentAt).toEqual(["public"]);
    });

    it("ends the job as retries_exhausted when it happens in the last allowed try", async () => {
      const { jobApi, deps } = raisedDuringEmbedding(["public", "internal"], MAX_ATTEMPTS);
      expect(await runIndexWorkerIteration(deps)).toEqual({ action: "failed", tryNext: true });
      expect(jobApi.jobs[0]).toMatchObject({ status: "failed", lastError: "retries_exhausted" });
      expect(jobApi.written).toEqual([]);
    });
  });

  it("treats already_completed as a no-op success (at-least-once)", async () => {
    const jobApi = new FakeIndexJobApi();
    const first = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(first.action).toBe("completed");
    // Re-queue a duplicate delivery against the succeeded fence via a second leased attempt
    // that writeChunks answers already_completed.
    jobApi.jobs[0]!.status = "leased";
    jobApi.jobs[0]!.leaseToken = "synthetic-index-lease-99";
    jobApi.jobs[0]!.fence = 99;
    jobApi.jobs[0]!.expiresAt = Date.now() + 60_000;
    jobApi.lease = async () => ({
      jobId: JOB_ID,
      organisationId: ORG,
      sourceVersionId: VERSION_ID,
      stage: "index",
      executor: "cloud_worker",
      parserGeneration: "v1",
      indexGeneration: 1,
      dataClass: "internal",
      leaseToken: "synthetic-index-lease-99",
      fence: 99,
      attempt: 2,
    });
    const priorStatus = jobApi.jobs[0]!.status;
    jobApi.writeChunks = async () => {
      expect(priorStatus).toBe("leased");
      return { outcome: "already_completed", chunkCount: 1, vectorCount: 0 };
    };
    const second = await runIndexWorkerIteration(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
    );
    expect(second).toEqual({ action: "already_completed", chunkCount: 1, vectorCount: 0 });
  });

  /** Acceptance box 3 (#13(4)): the production embed port and gateway, with only the network and the database doubled. */
  describe("says why a document was left without vectors", () => {
    const SENTINEL = "SENTINEL-DOCUMENT-TEXT";
    const PIN: LeasedEmbeddingIndex = {
      id: INDEX_ID,
      indexKey: "corpus",
      providerKey: "workers_ai",
      model: "@cf/baai/bge-m3",
      dimensions: 1024,
      metric: "cosine",
      generation: 1,
      status: "active",
      clearedFor: ["public", "internal"],
    };

    async function indexOne(dataClass: DataClass, indexes: LeasedEmbeddingIndex[], jobApi = new FakeIndexJobApi([queuedIndex({ dataClass })])) {
      const fetchImpl = vi.fn(async () =>
        Response.json({ success: true, result: { data: [Array.from({ length: 1024 }, () => 0.5)] } }),
      );
      const reserve = vi.fn<BudgetLedgerExec["reserve"]>(async (args) => args.attemptId);
      const embedder = createProductionPinnedEmbedder(
        {
          CONFIG_DB: { connectionString: "postgres://synthetic" },
          BUDGET_DB: { connectionString: "postgres://synthetic" },
          TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
          TOI_WORKERS_AI_TOKEN: "synthetic-token",
        },
        {
          providerSwitches: { states: async (keys) => new Map(keys.map((key) => [key, "on"])) },
          ledger: { reserve, reconcile: async () => undefined },
          fetchImpl,
        },
      );
      const events: IndexWorkerEvent[] = [];
      await runIndexWorkerIteration(
        createIndexWorkerDeps({
          jobApi,
          credential: () => WORKER_TOKEN,
          chunker: chunkerReturning([{ ...ONE_CHUNK, dataClass, text: SENTINEL, headings: [SENTINEL] }]),
          embed: createPinnedIndexEmbed({
            jobApi: { embeddingIndexesForLease: async () => ({ found: true, dataClass, indexes }) },
            embedder: embedder!,
          }),
          log: (event) => events.push(event),
        }),
      );
      assertNoLeaks(events);
      expect(JSON.stringify(events)).not.toContain(SENTINEL);
      return { jobApi, events, fetchImpl, reserve };
    }

    it.each<[string, LeasedEmbeddingIndex[], string]>([
      ["the class is not cleared for the index", [PIN], "class_not_cleared_for_index"],
      ["the organisation has no active index", [], "index_not_active"],
    ])("when %s: logged, nothing sent, the class unchanged", async (_name, indexes, lexicalOnlyReason) => {
      const { jobApi, events, fetchImpl, reserve } = await indexOne("client_confidential", indexes);
      expect(events.at(-1)).toEqual({ kind: "completed", jobId: JOB_ID, chunks: 1, vectors: 0, lexicalOnlyReason });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(jobApi.writeArgs).toEqual([{ embeddingIndexId: null }]);
      expect(jobApi.written[0]?.map((row) => [row.dataClass, row.embedding])).toEqual([["client_confidential", undefined]]);
    });

    it("gives no such reason for a document that was embedded", async () => {
      const { events, fetchImpl } = await indexOne("internal", [PIN]);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(events.at(-1)).toStrictEqual({ kind: "completed", jobId: JOB_ID, chunks: 1, vectors: 1 });
    });

    it("gives the reason when the write turns out to be done already", async () => {
      const jobApi = new FakeIndexJobApi([queuedIndex({ dataClass: "client_confidential" })]);
      jobApi.writeChunks = async () => ({ outcome: "already_completed", chunkCount: 1, vectorCount: 0 });
      const { events } = await indexOne("client_confidential", [PIN], jobApi);
      expect(events.at(-1)).toEqual({
        kind: "already_completed",
        jobId: JOB_ID,
        chunks: 1,
        vectors: 0,
        lexicalOnlyReason: "class_not_cleared_for_index",
      });
    });

    it("claims nothing was left without a vector when the write was refused", async () => {
      const jobApi = new FakeIndexJobApi([queuedIndex({ dataClass: "client_confidential" })]);
      jobApi.writeChunks = async () => ({ outcome: "refused" });
      const { events } = await indexOne("client_confidential", [PIN], jobApi);
      expect(JSON.stringify(events)).not.toContain("lexicalOnlyReason");
    });
  });

  it("pull loop stops on no_work without spinning", async () => {
    const jobApi = new FakeIndexJobApi([]);
    const outcomes = await runIndexWorkerPull(
      createIndexWorkerDeps({
        jobApi,
        credential: () => WORKER_TOKEN,
        chunker: chunkerReturning([ONE_CHUNK]),
        embed: embedReturning({ outcome: "lexical_only", reason: "index_not_active" }),
      }),
      { maxJobs: 4 },
    );
    expect(outcomes).toEqual([{ action: "no_work" }]);
    expect(jobApi.calls.filter((c) => c === "lease")).toHaveLength(1);
  });
});
