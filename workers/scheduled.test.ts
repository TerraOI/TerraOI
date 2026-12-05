import { afterEach, describe, expect, it, vi } from "vitest";

// Only `createJobApi` is replaced, and only where a test asks: no Hyperdrive or postgres is opened.
vi.mock("./job-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./job-db")>();
  return { ...actual, createJobApi: vi.fn(actual.createJobApi) };
});

import {
  resolveCloudExtractor,
  runScheduledCloudPull,
  runScheduledIndexPull,
  runScheduledPublishPull,
  runScheduledTick,
} from "./scheduled";
import { createJobApi } from "./job-db";
import { DEFAULT_LEASE_SECONDS, type ExtractorPort, type JobApiPort, type LeaseRow } from "./ocr-pull";
import type { IndexEmbedPort } from "./index-pull";

// A queued `mockReturnValueOnce` left unconsumed by a failing test must not leak into the next one;
// `mockReset` drops it and restores the wrapped real `createJobApi`.
afterEach(() => {
  vi.mocked(createJobApi).mockReset();
});

const idleExtractor: ExtractorPort = {
  extract: async () => ({ outcome: "unsupported", reason: "unsupported_document" }),
};

describe("resolveCloudExtractor (T-211 Cut E)", () => {
  it("returns the T-212-backed cloud extractor port", () => {
    const port = resolveCloudExtractor();
    expect(port).not.toBeNull();
    expect(typeof port?.extract).toBe("function");
  });
});

const idleEmbed: IndexEmbedPort = {
  embed: async () => ({ outcome: "lexical_only" }),
};

describe("runScheduledCloudPull (#170 cron)", () => {
  it("skips without leasing when the extractor is explicitly null", async () => {
    const log = vi.fn();
    const result = await runScheduledCloudPull(
      { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" },
      { extractor: null, log },
    );
    expect(result).toEqual({ skipped: "extractor_unwired" });
    expect(log).toHaveBeenCalledWith({ kind: "scheduled_skip", reason: "extractor_unwired" });
  });

  it("skips when JOB_DB is unbound", async () => {
    const result = await runScheduledCloudPull(
      { TOI_WORKER_TOKEN: "tok" },
      { extractor: idleExtractor },
    );
    expect(result).toEqual({ skipped: "job_db_unbound" });
  });
});

describe("runScheduledCloudPull runs the pull when wired (T-211, #230 N1)", () => {
  const BINDING = { connectionString: "postgres://x" };
  const LEASED: LeaseRow = {
    jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    organisationId: "11111111-1111-4111-8111-111111111111",
    sourceVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    stage: "extract",
    executor: "cloud_worker",
    parserGeneration: "v1",
    indexGeneration: 1,
    dataClass: "internal",
    leaseToken: "synthetic-lease-token-01",
    fence: 1,
    attempt: 1,
  };

  function fakeJobApi(overrides: Partial<JobApiPort> = {}): JobApiPort {
    const refuse = async () => {
      throw new Error("not expected in this test");
    };
    return {
      lease: vi.fn(async () => null),
      renew: vi.fn(refuse),
      objectRefForLease: vi.fn(refuse),
      complete: vi.fn(refuse),
      abort: vi.fn(refuse),
      retarget: vi.fn(refuse),
      ...overrides,
    };
  }

  function spyExtractor(): ExtractorPort & { extract: ReturnType<typeof vi.fn> } {
    return { extract: vi.fn(idleExtractor.extract) };
  }

  it("binds the job API from JOB_DB and leases extract work with the worker token", async () => {
    const jobApi = fakeJobApi();
    vi.mocked(createJobApi).mockReturnValueOnce(jobApi);
    const extractor = spyExtractor();
    const log = vi.fn();

    const result = await runScheduledCloudPull(
      { JOB_DB: BINDING, TOI_WORKER_TOKEN: "tok" },
      { extractor, log },
    );

    expect(result).toEqual([{ action: "no_work" }]);
    expect(createJobApi).toHaveBeenLastCalledWith({ binding: BINDING });
    expect(jobApi.lease).toHaveBeenCalledTimes(1);
    expect(jobApi.lease).toHaveBeenCalledWith({
      credential: "tok",
      stage: "extract",
      leaseSeconds: DEFAULT_LEASE_SECONDS,
    });
    expect(extractor.extract).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("returns every iteration outcome until the queue is empty", async () => {
    const lease = vi.fn<JobApiPort["lease"]>().mockResolvedValueOnce(LEASED).mockResolvedValueOnce(null);
    const jobApi = fakeJobApi({
      lease,
      objectRefForLease: vi.fn(async () => ({ found: false as const })),
      renew: vi.fn(async () => ({
        outcome: "renewed" as const,
        expiresAt: "2026-12-03T12:00:00.000Z",
        fence: 1,
      })),
      abort: vi.fn(async () => ({ outcome: "aborted" as const })),
    });
    vi.mocked(createJobApi).mockReturnValueOnce(jobApi);
    const extractor = spyExtractor();

    const result = await runScheduledCloudPull(
      { JOB_DB: BINDING, TOI_WORKER_TOKEN: "tok" },
      { extractor },
    );

    expect(result).toEqual([
      { action: "aborted", reason: "object_missing" },
      { action: "no_work" },
    ]);
    expect(jobApi.abort).toHaveBeenCalledWith({
      credential: "tok",
      jobId: LEASED.jobId,
      leaseToken: LEASED.leaseToken,
      fence: LEASED.fence,
      reason: "object_missing",
    });
    expect(extractor.extract).not.toHaveBeenCalled();
  });

  it("reports a missing worker token from inside the pull, without leasing", async () => {
    const jobApi = fakeJobApi();
    vi.mocked(createJobApi).mockReturnValueOnce(jobApi);

    const result = await runScheduledCloudPull({ JOB_DB: BINDING }, { extractor: spyExtractor() });

    expect(result).toEqual([{ action: "credential_missing" }]);
    expect(jobApi.lease).not.toHaveBeenCalled();
  });

  it("skips when the job API cannot be bound from JOB_DB", async () => {
    vi.mocked(createJobApi).mockReturnValueOnce(null);
    const log = vi.fn();

    const result = await runScheduledCloudPull(
      { JOB_DB: BINDING, TOI_WORKER_TOKEN: "tok" },
      { extractor: spyExtractor(), log },
    );

    expect(result).toEqual({ skipped: "job_db_unbound" });
    expect(log).toHaveBeenCalledWith({ kind: "scheduled_skip", reason: "job_db_unbound" });
  });
});

describe("runScheduledIndexPull (T-113 index consumer)", () => {
  it("skips without leasing when the embed port is unwired", async () => {
    const log = vi.fn();
    const result = await runScheduledIndexPull(
      { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" },
      { indexEmbed: null, log },
    );
    expect(result).toEqual({ skipped: "index_embed_unwired" });
    expect(log).toHaveBeenCalledWith({ kind: "scheduled_skip", reason: "index_embed_unwired" });
  });

  it("skips when JOB_DB is unbound", async () => {
    const result = await runScheduledIndexPull(
      { TOI_WORKER_TOKEN: "tok" },
      { indexEmbed: idleEmbed },
    );
    expect(result).toEqual({ skipped: "job_db_unbound" });
  });
});

describe("runScheduledPublishPull (T-113 publish consumer)", () => {
  it("skips when JOB_DB is unbound", async () => {
    const log = vi.fn();
    const result = await runScheduledPublishPull({ TOI_WORKER_TOKEN: "tok" }, { log });
    expect(result).toEqual({ skipped: "job_db_unbound" });
    expect(log).toHaveBeenCalledWith({ kind: "scheduled_skip", reason: "job_db_unbound" });
  });

  it("skips when the worker token is missing", async () => {
    const result = await runScheduledPublishPull({
      JOB_DB: { connectionString: "postgres://x" },
    });
    expect(result).toEqual({ skipped: "worker_token_missing" });
  });
});

describe("runScheduledTick (#99 outbox + #170 pull + T-113 index/publish)", () => {
  it("dispatches outbox even when extract and index ports are unwired", async () => {
    const log = vi.fn();
    const result = await runScheduledTick(
      { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" },
      {
        extractor: null,
        indexEmbed: null,
        publishJobApi: null,
        log,
        dispatchOutbox: async () => ({ processed: 2, enqueued: 1, skipped: 1 }),
      },
    );
    expect(result.outbox).toEqual({ processed: 2, enqueued: 1, skipped: 1 });
    expect(result.pull).toEqual({ skipped: "extractor_unwired" });
    expect(result.indexPull).toEqual({ skipped: "index_embed_unwired" });
    expect(result.publishPull).toEqual({ skipped: "publish_unwired" });
    expect(log).toHaveBeenCalledWith({
      kind: "outbox_dispatch",
      result: { processed: 2, enqueued: 1, skipped: 1 },
    });
  });

  it("skips outbox when JOB_DB is unbound and still reports pull skips", async () => {
    const result = await runScheduledTick(
      { TOI_WORKER_TOKEN: "tok" },
      { extractor: null, indexEmbed: null, publishJobApi: null },
    );
    expect(result.outbox).toEqual({ skipped: "job_db_unbound" });
    expect(result.pull).toEqual({ skipped: "extractor_unwired" });
    expect(result.indexPull).toEqual({ skipped: "index_embed_unwired" });
    expect(result.publishPull).toEqual({ skipped: "publish_unwired" });
  });

  it("skips outbox when the worker token is missing", async () => {
    const result = await runScheduledTick(
      { JOB_DB: { connectionString: "postgres://x" } },
      { extractor: null, indexEmbed: null, publishJobApi: null },
    );
    expect(result.outbox).toEqual({ skipped: "worker_token_missing" });
    expect(result.publishPull).toEqual({ skipped: "publish_unwired" });
  });
});
