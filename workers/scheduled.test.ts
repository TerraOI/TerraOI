import { afterEach, describe, expect, it, vi } from "vitest";

// Only `createJobApi` and `createIndexJobApi` are replaced, and only where a test asks: no Hyperdrive
// or postgres is opened.
vi.mock("./job-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./job-db")>();
  return {
    ...actual,
    createJobApi: vi.fn(actual.createJobApi),
    createIndexJobApi: vi.fn(actual.createIndexJobApi),
  };
});

import {
  createDefaultIndexChunker,
  resolveCloudExtractor,
  resolveIndexEmbed,
  runScheduledCloudPull,
  runScheduledIndexPull,
  runScheduledPublishPull,
  runScheduledTick,
} from "./scheduled";
import { createIndexJobApi, createJobApi } from "./job-db";
import { DEFAULT_LEASE_SECONDS, type ExtractorPort, type JobApiPort, type LeaseRow } from "./ocr-pull";
import type { IndexEmbedPort, IndexJobApiPort } from "./index-pull";
import type { PublishJobApiPort } from "./publish-pull";

// A queued `mockReturnValueOnce` left unconsumed by a failing test must not leak into the next one;
// `mockReset` drops it and restores the wrapped real `createJobApi` / `createIndexJobApi`.
afterEach(() => {
  vi.mocked(createJobApi).mockReset();
  vi.mocked(createIndexJobApi).mockReset();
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

describe("createDefaultIndexChunker (T-113, F12 locators from extraction_artifacts)", () => {
  const job = {
    sourceVersionId: "11111111-1111-4111-8111-111111111111",
    parserGeneration: "v1",
    dataClass: "internal" as const,
  };

  it("keeps a DOCX artifact's section and makes up no page for it", async () => {
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [{ artifactIndex: 0, bodyText: "Rebar cover is 40 mm.", locator: { section: "Scope > Rebar" } }],
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.section).toBe("Scope > Rebar");
    expect(chunks[0]?.page).toBeUndefined();
  });

  it("chunks a form's stored text, which comes with an empty locator (#535)", async () => {
    const bodyText = "airframe_check: tether checked\nbattery_pct: 92\nweather_notes: wind 4 m/s";
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [{ artifactIndex: 0, bodyText, locator: {} }],
    });
    expect(chunks.map(({ text, page, section, table }) => ({ text, page, section, table }))).toEqual([
      { text: bodyText, page: undefined, section: undefined, table: undefined },
    ]);
  });

  it("packs a document more coarsely when it would pass the 2,000 chunks one version may hold (#534)", async () => {
    // Two 610-character paragraphs do not fit one default chunk, so 2,100 of them are 2,100 chunks.
    const paragraphs = Array.from({ length: 2_100 }, (_, i) => `${i} `.padEnd(610, "x"));
    const artifacts = Array.from({ length: 21 }, (_, i) => ({
      artifactIndex: i,
      bodyText: paragraphs.slice(i * 100, (i + 1) * 100).join("\n\n"),
      locator: { section: `Part ${i}` },
    }));
    const chunks = await createDefaultIndexChunker().chunk({ ...job, artifacts });
    expect(chunks.length).toBeLessThanOrEqual(2_000);
    expect(chunks.map((chunk) => chunk.text).join("\n") === paragraphs.join("\n")).toBe(true);
    for (const chunk of chunks) expect(chunk.section).toBe(`Part ${Math.floor(Number.parseInt(chunk.text, 10) / 100)}`);
  });

  it("keeps an XLSX artifact's table locator and makes up no page for it", async () => {
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [{ artifactIndex: 3, bodyText: "1.4 m", locator: { table: "Sheet1!B3 under header Depth" } }],
    });
    expect(chunks.map((chunk) => [chunk.page, chunk.table])).toEqual([
      [undefined, "Sheet1!B3 under header Depth"],
    ]);
  });

  it("keeps PDF pages, orders artifacts by index and drops whitespace-only artifacts", async () => {
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [
        { artifactIndex: 2, bodyText: "Rebar at 12 cm along line L1.", locator: { page: 3 } },
        { artifactIndex: 1, bodyText: "  \n ", locator: { page: 2 } },
        { artifactIndex: 0, bodyText: "Trace spacing a quarter metre.", locator: { page: 1 } },
      ],
    });
    expect(chunks.map((chunk) => [chunk.page, chunk.text])).toEqual([
      [1, "Trace spacing a quarter metre."],
      [3, "Rebar at 12 cm along line L1."],
    ]);
  });

  it("passes the hidden mark of an XLSX artifact on to its chunk (#463)", async () => {
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [
        { artifactIndex: 0, bodyText: "1.4 m", locator: { table: "S!B3:C3", hidden: true } },
        { artifactIndex: 1, bodyText: "1.6 m", locator: { table: "S!B4:C4" } },
      ],
    });
    expect(chunks.map((chunk) => [chunk.table, chunk.hidden])).toEqual([["S!B3:C3", true], ["S!B4:C4", undefined]]);
  });

  it("ignores locator values of the wrong type rather than writing them", async () => {
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [{ artifactIndex: 0, bodyText: "Text.", locator: { page: "1", section: 7, table: null } }],
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).not.toHaveProperty("page");
    expect(chunks[0]).not.toHaveProperty("section");
    expect(chunks[0]).not.toHaveProperty("table");
  });

  it("marks no artifact as markdown, so a '#' line in a PDF is text and not a heading (#865 item 2)", async () => {
    const bodyText = "Airframe summary.\n# of rotors: 4\nPayload 2 kg.";
    const chunks = await createDefaultIndexChunker().chunk({
      ...job,
      artifacts: [{ artifactIndex: 0, bodyText, locator: { page: 1 } }],
    });
    expect(chunks.map((chunk) => [chunk.page, chunk.headings, chunk.text])).toEqual([[1, [], bodyText]]);
  });
});

const idleEmbed: IndexEmbedPort = {
  embed: async () => ({ outcome: "lexical_only", reason: "index_not_active" }),
};

describe("runScheduledCloudPull (#170 cron)", () => {
  it("skips without leasing when the extractor is explicitly null", async () => {
    const log = vi.fn();
    const result = await runScheduledCloudPull(
      { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" },
      { extractor: null, log },
    );
    expect(result).toEqual({ skipped: "extractor_unwired" });
    expect(log).toHaveBeenCalledWith({ stage: "extract", kind: "scheduled_skip", reason: "extractor_unwired" });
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
    expect(log).toHaveBeenCalledWith({ stage: "extract", kind: "scheduled_skip", reason: "job_db_unbound" });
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
    expect(log).toHaveBeenCalledWith({ stage: "index", kind: "scheduled_skip", reason: "index_embed_unwired" });
  });

  it("leases nothing while the embedding provider is switched off, so the jobs stay queued", async () => {
    const log = vi.fn();
    const result = await runScheduledIndexPull(
      { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" },
      { indexEmbed: { ...idleEmbed, routeOpen: async () => false }, log },
    );
    expect(result).toEqual({ skipped: "index_embed_route_closed" });
    expect(log).toHaveBeenCalledWith({ stage: "index", kind: "scheduled_skip", reason: "index_embed_route_closed" });
    expect(createIndexJobApi).not.toHaveBeenCalled();
  });

  it("wires the embed port only when every binding it needs is present", () => {
    const env = {
      JOB_DB: { connectionString: "postgres://x" },
      CONFIG_DB: { connectionString: "postgres://y" },
      BUDGET_DB: { connectionString: "postgres://z" },
      TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
      TOI_WORKERS_AI_TOKEN: "synthetic-token",
    };
    expect(resolveIndexEmbed(env)).not.toBeNull();
    for (const name of Object.keys(env)) {
      expect(resolveIndexEmbed({ ...env, [name]: undefined }), name).toBeNull();
    }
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
    expect(log).toHaveBeenCalledWith({ stage: "publish", kind: "scheduled_skip", reason: "job_db_unbound" });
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
      stage: "outbox", kind: "outbox_dispatch",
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

describe("runScheduledTick checks the providers last (#1036)", () => {
  const ENV = { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" };
  const unused = async () => {
    throw new Error("not expected in this test");
  };

  it("a check that never ends holds up no pull", async () => {
    const done: string[] = [];
    const leasing = (stage: string) => vi.fn(async () => (done.push(stage), null));
    vi.mocked(createJobApi).mockReturnValueOnce({
      lease: leasing("extract"), renew: unused, objectRefForLease: unused, complete: unused, abort: unused, retarget: unused,
    });
    const publishJobApi: PublishJobApiPort = { lease: leasing("publish"), renew: unused, abort: unused, publishVersion: unused };

    await new Promise<void>((checkStarted) => {
      void runScheduledTick(ENV, {
        extractor: idleExtractor,
        indexEmbed: null,
        publishJobApi,
        dispatchOutbox: async () => (done.push("outbox"), { processed: 0, enqueued: 0, skipped: 0 }),
        checkProviders: () => {
          checkStarted();
          return new Promise(() => undefined);
        },
      });
    });

    expect(done).toEqual(["outbox", "extract", "publish"]);
  });

  it("hands the check this Worker's bindings, returns its result and logs its events under their own stage", async () => {
    const log = vi.fn();
    const env = { ...ENV, CONFIG_DB: { connectionString: "postgres://config" } };
    const result = await runScheduledTick(env, {
      extractor: null,
      indexEmbed: null,
      publishJobApi: null,
      log,
      checkProviders: async (given, deps) => {
        expect(given).toBe(env);
        deps?.log?.({ kind: "providers_not_configured", providers: ["claude"] });
        return { checked: 4, notConfigured: ["claude"] };
      },
      dispatchOutbox: async () => ({ processed: 0, enqueued: 0, skipped: 0 }),
    });
    expect(result.health).toEqual({ checked: 4, notConfigured: ["claude"] });
    expect(log).toHaveBeenCalledWith({ stage: "health", kind: "providers_not_configured", providers: ["claude"] });
  });
});

// One pull throwing (a database error from the lease, a port that crashes) must not take the later
// pulls down with it: each stage has its own queue, and the tick is the only thing that drains them.
describe("runScheduledTick isolates each pull", () => {
  const ENV = { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" };
  const SECRET_TEXT = "lease failed postgres://inner-host:5432/prod";
  const outbox = async () => ({ processed: 0, enqueued: 0, skipped: 0 });

  function throwing(): never {
    throw new Error(SECRET_TEXT);
  }

  function idleIndexApi(): IndexJobApiPort & { lease: ReturnType<typeof vi.fn> } {
    const refuse = async () => throwing();
    return {
      lease: vi.fn(async () => null),
      renew: vi.fn(refuse),
      abort: vi.fn(refuse),
      release: vi.fn(refuse),
      artifactsForLease: vi.fn(refuse),
      writeChunks: vi.fn(refuse),
    };
  }

  function idlePublishApi(): PublishJobApiPort & { lease: ReturnType<typeof vi.fn> } {
    const refuse = async () => throwing();
    return {
      lease: vi.fn(async () => null),
      renew: vi.fn(refuse),
      abort: vi.fn(refuse),
      publishVersion: vi.fn(refuse),
    };
  }

  it("extract pull throws: index and publish pulls still run and the result records the failure", async () => {
    vi.mocked(createJobApi).mockImplementationOnce(throwing);
    const indexApi = idleIndexApi();
    vi.mocked(createIndexJobApi).mockReturnValueOnce(indexApi);
    const publishApi = idlePublishApi();
    const log = vi.fn();

    const result = await runScheduledTick(ENV, {
      extractor: idleExtractor,
      indexEmbed: idleEmbed,
      publishJobApi: publishApi,
      dispatchOutbox: outbox,
      log,
    });

    expect(result.pull).toEqual({ skipped: "extract_pull_failed" });
    expect(result.indexPull).toEqual([{ action: "no_work" }]);
    expect(result.publishPull).toEqual([{ action: "no_work" }]);
    expect(indexApi.lease).toHaveBeenCalledTimes(1);
    expect(publishApi.lease).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({ stage: "extract", kind: "scheduled_skip", reason: "extract_pull_failed" });
    // A fixed marker only: the error's text can carry connection detail.
    expect(JSON.stringify(result) + JSON.stringify(log.mock.calls)).not.toMatch(/inner-host|postgres:\/\//);
  });

  it("index pull throws: publish pull still runs", async () => {
    vi.mocked(createIndexJobApi).mockImplementationOnce(throwing);
    const publishApi = idlePublishApi();
    const log = vi.fn();

    const result = await runScheduledTick(ENV, {
      extractor: null,
      indexEmbed: idleEmbed,
      publishJobApi: publishApi,
      dispatchOutbox: outbox,
      log,
    });

    expect(result.pull).toEqual({ skipped: "extractor_unwired" });
    expect(result.indexPull).toEqual({ skipped: "index_pull_failed" });
    expect(result.publishPull).toEqual([{ action: "no_work" }]);
    expect(publishApi.lease).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({ stage: "index", kind: "scheduled_skip", reason: "index_pull_failed" });
  });

  it("publish pull throws: the tick still resolves with the earlier results", async () => {
    const publishApi = idlePublishApi();
    publishApi.lease.mockImplementationOnce(async () => throwing());
    const log = vi.fn();

    const result = await runScheduledTick(ENV, {
      extractor: null,
      indexEmbed: null,
      publishJobApi: publishApi,
      dispatchOutbox: outbox,
      log,
    });

    expect(result.outbox).toEqual({ processed: 0, enqueued: 0, skipped: 0 });
    expect(result.publishPull).toEqual({ skipped: "publish_pull_failed" });
    expect(log).toHaveBeenCalledWith({ stage: "publish", kind: "scheduled_skip", reason: "publish_pull_failed" });
    expect(JSON.stringify(result) + JSON.stringify(log.mock.calls)).not.toMatch(/inner-host|postgres:\/\//);
  });
});

// The cron is the only caller of the three loops, so the tick's log is the only place their events
// can surface: a job that was leased and then aborted, or a stage that cannot run, has to leave a
// line. An empty queue is the normal answer once per stage per minute and leaves none.
describe("the pulls report through the tick's log", () => {
  const ENV = { JOB_DB: { connectionString: "postgres://x" }, TOI_WORKER_TOKEN: "tok" };
  const JOB_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const VERSION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const SECRET_TEXT = "object ref failed postgres://inner-host:5432/prod";
  const renewed = async () => ({ outcome: "renewed" as const, expiresAt: "2026-12-03T12:00:00.000Z", fence: 1 });
  const aborted = async () => ({ outcome: "aborted" as const });
  const unexpected = async () => {
    throw new Error("not expected in this test");
  };

  function leased(stage: LeaseRow["stage"]): LeaseRow {
    return {
      jobId: JOB_ID,
      organisationId: "11111111-1111-4111-8111-111111111111",
      sourceVersionId: VERSION_ID,
      stage,
      executor: "cloud_worker",
      parserGeneration: "v1",
      indexGeneration: 1,
      dataClass: "internal",
      leaseToken: "synthetic-lease-token-01",
      fence: 1,
      attempt: 1,
    };
  }

  /** Leases one job, then answers an empty queue. */
  function extractApi(overrides: Partial<JobApiPort> = {}): JobApiPort {
    return {
      lease: vi.fn<JobApiPort["lease"]>().mockResolvedValueOnce(leased("extract")).mockResolvedValue(null),
      renew: vi.fn(renewed),
      objectRefForLease: vi.fn(async () => ({ found: false as const })),
      complete: vi.fn(unexpected),
      abort: vi.fn(aborted),
      retarget: vi.fn(unexpected),
      ...overrides,
    };
  }

  function eventsOf(log: ReturnType<typeof vi.fn>): unknown[] {
    return log.mock.calls.map(([event]) => event as unknown);
  }

  it("extract: a leased job that is aborted leaves its events, and the empty queue after it leaves none", async () => {
    vi.mocked(createJobApi).mockReturnValueOnce(extractApi());
    const log = vi.fn();

    const result = await runScheduledCloudPull(ENV, { extractor: idleExtractor, log });

    expect(result).toEqual([{ action: "aborted", reason: "object_missing" }, { action: "no_work" }]);
    expect(eventsOf(log)).toEqual([
      { stage: "extract", kind: "leased", jobId: JOB_ID, attempt: 1, executor: "cloud_worker", dataClass: "internal" },
      { stage: "extract", kind: "object_ref_refused", jobId: JOB_ID },
      { stage: "extract", kind: "aborted", jobId: JOB_ID, reason: "object_missing" },
    ]);
  });

  it("index: a leased job that is aborted leaves its events", async () => {
    const indexApi: IndexJobApiPort = {
      lease: vi.fn<IndexJobApiPort["lease"]>().mockResolvedValueOnce(leased("index")).mockResolvedValue(null),
      renew: vi.fn(renewed),
      abort: vi.fn(aborted),
      release: vi.fn(unexpected),
      artifactsForLease: vi.fn(async () => ({ found: false as const })),
      writeChunks: vi.fn(unexpected),
    };
    vi.mocked(createIndexJobApi).mockReturnValueOnce(indexApi);
    const log = vi.fn();

    const result = await runScheduledIndexPull(ENV, { indexEmbed: idleEmbed, log });

    expect(result).toEqual([{ action: "aborted", reason: "object_missing" }, { action: "no_work" }]);
    expect(eventsOf(log)).toEqual([
      { stage: "index", kind: "leased", jobId: JOB_ID, attempt: 1, dataClass: "internal" },
      { stage: "index", kind: "artifacts_refused", jobId: JOB_ID },
      { stage: "index", kind: "aborted", jobId: JOB_ID, reason: "object_missing" },
    ]);
  });

  it("publish: a version held for review leaves its events", async () => {
    const publishApi: PublishJobApiPort = {
      lease: vi.fn<PublishJobApiPort["lease"]>().mockResolvedValueOnce(leased("publish")).mockResolvedValue(null),
      renew: vi.fn(renewed),
      abort: vi.fn(unexpected),
      publishVersion: vi.fn(async () => ({
        outcome: "awaiting_review" as const,
        sourceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        sourceVersionId: VERSION_ID,
      })),
    };
    const log = vi.fn();

    const result = await runScheduledPublishPull(ENV, { publishJobApi: publishApi, log });

    expect(result).toEqual([{ action: "held_for_review", sourceVersionId: VERSION_ID }, { action: "no_work" }]);
    expect(eventsOf(log)).toEqual([
      { stage: "publish", kind: "leased", jobId: JOB_ID, attempt: 1, dataClass: "internal" },
      { stage: "publish", kind: "held_for_review", jobId: JOB_ID, sourceVersionId: VERSION_ID },
    ]);
  });

  it("a tick logs the loop's events between its own markers, in order", async () => {
    vi.mocked(createJobApi).mockReturnValueOnce(extractApi());
    const log = vi.fn();

    await runScheduledTick(ENV, {
      extractor: idleExtractor,
      indexEmbed: null,
      publishJobApi: null,
      dispatchOutbox: async () => ({ processed: 1, enqueued: 1, skipped: 0 }),
      log,
    });

    expect(eventsOf(log)).toEqual([
      { stage: "outbox", kind: "outbox_dispatch", result: { processed: 1, enqueued: 1, skipped: 0 } },
      { stage: "extract", kind: "leased", jobId: JOB_ID, attempt: 1, executor: "cloud_worker", dataClass: "internal" },
      { stage: "extract", kind: "object_ref_refused", jobId: JOB_ID },
      { stage: "extract", kind: "aborted", jobId: JOB_ID, reason: "object_missing" },
      { stage: "index", kind: "scheduled_skip", reason: "index_embed_unwired" },
      { stage: "publish", kind: "scheduled_skip", reason: "publish_unwired" },
      { stage: "health", kind: "scheduled_skip", reason: "config_db_unbound" },
    ]);
  });

  it("a pull that throws mid-job leaves the lease event and then the fixed failure marker, never the error", async () => {
    vi.mocked(createJobApi).mockReturnValueOnce(
      extractApi({
        objectRefForLease: vi.fn(async () => {
          throw new Error(SECRET_TEXT);
        }),
      }),
    );
    const log = vi.fn();

    const result = await runScheduledTick(ENV, {
      extractor: idleExtractor,
      indexEmbed: null,
      publishJobApi: null,
      dispatchOutbox: async () => ({ processed: 0, enqueued: 0, skipped: 0 }),
      log,
    });

    expect(result.pull).toEqual({ skipped: "extract_pull_failed" });
    expect(eventsOf(log).slice(0, 2)).toEqual([
      { stage: "extract", kind: "leased", jobId: JOB_ID, attempt: 1, executor: "cloud_worker", dataClass: "internal" },
      { stage: "extract", kind: "scheduled_skip", reason: "extract_pull_failed" },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/inner-host|postgres:\/\//);
  });

  it("a tick with every stage wired and nothing to do writes no line (#648)", async () => {
    const idle = async () => null;
    vi.mocked(createJobApi).mockReturnValueOnce(extractApi({ lease: vi.fn(idle) }));
    vi.mocked(createIndexJobApi).mockReturnValueOnce({
      lease: vi.fn(idle),
      renew: vi.fn(unexpected),
      abort: vi.fn(unexpected),
      release: vi.fn(unexpected),
      artifactsForLease: vi.fn(unexpected),
      writeChunks: vi.fn(unexpected),
    });
    const publishApi: PublishJobApiPort = {
      lease: vi.fn(idle),
      renew: vi.fn(unexpected),
      abort: vi.fn(unexpected),
      publishVersion: vi.fn(unexpected),
    };
    const log = vi.fn();

    const result = await runScheduledTick(ENV, {
      extractor: idleExtractor,
      indexEmbed: idleEmbed,
      publishJobApi: publishApi,
      dispatchOutbox: async () => ({ processed: 0, enqueued: 0, skipped: 0 }),
      checkProviders: async () => ({ checked: 5, notConfigured: [] }),
      log,
    });

    expect(result.pull).toEqual([{ action: "no_work" }]);
    expect(result.indexPull).toEqual([{ action: "no_work" }]);
    expect(result.publishPull).toEqual([{ action: "no_work" }]);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    { processed: 1, enqueued: 0, skipped: 0 },
    { processed: 0, enqueued: 1, skipped: 0 },
    { processed: 0, enqueued: 0, skipped: 1 },
  ])("a dispatch with any count above zero writes one outbox line: %o", async (counts) => {
    const log = vi.fn();
    await runScheduledTick(ENV, {
      extractor: null,
      indexEmbed: null,
      publishJobApi: null,
      dispatchOutbox: async () => counts,
      log,
    });
    expect(eventsOf(log).filter((event) => (event as { stage: string }).stage === "outbox")).toEqual([
      { stage: "outbox", kind: "outbox_dispatch", result: counts },
    ]);
  });

  it("a dispatch that is refused writes a line for the outbox stage", async () => {
    const log = vi.fn();
    await runScheduledTick(ENV, {
      extractor: null,
      indexEmbed: null,
      publishJobApi: null,
      dispatchOutbox: async () => {
        throw new Error(SECRET_TEXT);
      },
      log,
    });
    expect(eventsOf(log)[0]).toEqual({ stage: "outbox", kind: "scheduled_skip", reason: "dispatch_refused" });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/inner-host|postgres:\/\//);
  });
});
