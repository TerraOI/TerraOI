import { afterEach, describe, expect, it, vi } from "vitest";

// `cloudflare:workers` exists only inside the Workers runtime. The entrypoint needs nothing from it
// but a base class that keeps `env`, so the test supplies that and loads the real module.
vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    readonly ctx: unknown;
    readonly env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import ExtractionWorker, { ObjectUrlMint } from "./object-url-entrypoint";

const CTX = { waitUntil: () => undefined };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ObjectUrlMint.mintObjectUrl (#550)", () => {
  it("logs why it could not mint as one closed line, and tells the caller only that it may pass", async () => {
    const written = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const args = {
      tokenHash: "a".repeat(64),
      jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      leaseToken: "synthetic-lease",
      fence: 1,
    };

    const result = await new ObjectUrlMint(CTX, {}).mintObjectUrl(args);

    expect(result).toEqual({ ok: false, temporary: true });
    expect(written.mock.calls).toEqual([['{"kind":"object_url_unavailable","reason":"job_db_unbound"}']]);
  });
});

describe("ExtractionWorker.scheduled (#170 cron)", () => {
  // With nothing bound, no stage can run. That is the deployment an operator most needs to hear
  // about, and before this the cron said nothing at all.
  it("writes one JSON line per tick event, so a stage that cannot run is visible", async () => {
    const written = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await new ExtractionWorker(CTX, {}).scheduled();

    const lines = written.mock.calls.map((args) => {
      expect(args).toHaveLength(1);
      return JSON.parse(String(args[0])) as unknown;
    });
    expect(lines).toEqual([
      { stage: "outbox", kind: "scheduled_skip", reason: "job_db_unbound" },
      { stage: "extract", kind: "scheduled_skip", reason: "job_db_unbound" },
      { stage: "index", kind: "scheduled_skip", reason: "index_embed_unwired" },
      { stage: "publish", kind: "scheduled_skip", reason: "job_db_unbound" },
      { stage: "health", kind: "scheduled_skip", reason: "config_db_unbound" },
    ]);
  });

  it("names a missing worker token without writing the binding it does hold", async () => {
    const written = vi.spyOn(console, "log").mockImplementation(() => undefined);
    // Never opened: with no token the outbox dispatch and the publish pull stop before a socket, and
    // the extract pull stops at its own credential check.
    const env = { JOB_DB: { connectionString: "postgres://inner-host:5432/prod" } };

    await new ExtractionWorker(CTX, env).scheduled();

    const text = written.mock.calls.map((args) => String(args[0])).join("\n");
    expect(text).toContain('{"stage":"outbox","kind":"scheduled_skip","reason":"worker_token_missing"}');
    expect(text).toContain('{"stage":"extract","kind":"credential_unavailable"}');
    expect(text).toContain('{"stage":"publish","kind":"scheduled_skip","reason":"worker_token_missing"}');
    expect(text).not.toMatch(/inner-host|postgres:\/\//);
  });
});
