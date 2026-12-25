import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createEmbeddingIndexReader,
  createIndexJobApi,
  createJobApi,
  createPublishJobApi,
  dispatchOutboxEvents,
  lookupObjectRefByTokenHash,
  type JobSql,
} from "./job-db";

const TOKEN = "Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2";
const DIGEST = createHash("sha256").update(TOKEN, "utf8").digest("hex");
const JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONTENT_HASH = "c".repeat(64);
const ORG = "11111111-1111-4111-8111-111111111111";
const VERSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EVENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

type Call = { sql: string; values: unknown[] };

function recordingSql(handler: (call: Call) => Promise<Record<string, unknown>[]>): {
  sql: JobSql;
  calls: Call[];
} {
  const calls: Call[] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, index) => acc + part + (index < values.length ? `$${index + 1}` : ""), "");
    const call = { sql: text.replace(/\s+/g, " ").trim(), values };
    calls.push(call);
    return handler(call);
  }) as JobSql;
  sql.end = async () => undefined;
  return { sql, calls };
}

describe("createJobApi — JOB_DB Hyperdrive adapter (T-211 PR-3a)", () => {
  it("returns null when JOB_DB is not bound (honest unavailable)", () => {
    expect(createJobApi({})).toBeNull();
    expect(createJobApi({ binding: null })).toBeNull();
  });

  it("hashes the presented credential before SQL and never sends the clear token", async () => {
    const { sql, calls } = recordingSql(async () => [
      {
        o_found: false,
      },
    ]);
    const api = createJobApi({ openSql: () => sql })!;
    await api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("job_api.lease_parse_job_v1");
    expect(calls[0]?.values[0]).toBe(DIGEST);
    expect(calls[0]?.values).not.toContain(TOKEN);
    expect(JSON.stringify(calls[0]?.values)).not.toContain(TOKEN);
  });

  it("maps a found lease row into the JobApiPort camelCase shape", async () => {
    const { sql } = recordingSql(async () => [
      {
        o_found: true,
        o_job_id: JOB,
        o_organisation_id: ORG,
        o_source_version_id: VERSION,
        o_stage: "extract",
        o_executor: "local_box",
        o_parser_generation: "v1",
        o_index_generation: 1,
        o_data_class: "internal",
        o_lease_token: "lease-token-1",
        o_fence: "3",
        o_attempt: 2,
      },
    ]);
    const api = createJobApi({ openSql: () => sql })!;
    await expect(api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 })).resolves.toEqual({
      jobId: JOB,
      organisationId: ORG,
      sourceVersionId: VERSION,
      stage: "extract",
      executor: "local_box",
      parserGeneration: "v1",
      indexGeneration: 1,
      dataClass: "internal",
      leaseToken: "lease-token-1",
      fence: 3,
      attempt: 2,
    });
  });

  // `o_fence` is SQL `bigint`, and the `postgres` driver hands int8 back as a string.
  describe("o_fence as the driver returns it (int8)", () => {
    const LEASE_ROW = {
      o_found: true,
      o_job_id: JOB,
      o_organisation_id: ORG,
      o_source_version_id: VERSION,
      o_stage: "extract",
      o_executor: "local_box",
      o_parser_generation: "v1",
      o_index_generation: 1,
      o_data_class: "internal",
      o_lease_token: "lease-token-1",
      o_attempt: 2,
    };
    // The lease and renew every job API shares; each port takes the same arguments.
    type LeaseRenew = Pick<NonNullable<ReturnType<typeof createJobApi>>, "lease" | "renew">;
    type Factory = (deps: { openSql: () => JobSql }) => LeaseRenew | null;
    const FACTORIES: [string, Factory][] = [
      ["createJobApi", createJobApi],
      ["createIndexJobApi", createIndexJobApi],
      ["createPublishJobApi", createPublishJobApi],
    ];
    const ACCEPTED: [string, unknown, number][] = [
      ["an all-digit string", "4", 4],
      ["a number", 4, 4],
      ["zero as a string", "0", 0],
    ];
    const REFUSED: [string, unknown][] = [
      ["a non-numeric string", "4x"],
      ["an empty string", ""],
      ["a negative string", "-4"],
      ["a negative number", -4],
      ["a fractional number", 4.5],
      ["a string past the safe integer range", "9007199254740993"],
      ["null", null],
    ];

    function apiReturning(factory: Factory, fence: unknown): LeaseRenew {
      const { sql } = recordingSql(async (call) =>
        call.sql.includes("renew_parse_lease_v1")
          ? [{ o_outcome: "renewed", o_expires_at: new Date("2026-11-21T12:00:00.000Z"), o_fence: fence }]
          : [{ ...LEASE_ROW, o_fence: fence }],
      );
      return factory({ openSql: () => sql })!;
    }

    describe.each(FACTORIES)("%s", (_name, factory) => {
      it.each(ACCEPTED)("lease and renew accept %s", async (_label, fence, expected) => {
        const api = apiReturning(factory, fence);
        await expect(api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 })).resolves.toMatchObject({
          jobId: JOB,
          fence: expected,
        });
        await expect(
          api.renew({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, leaseSeconds: 300 }),
        ).resolves.toEqual({ outcome: "renewed", expiresAt: "2026-11-21T12:00:00.000Z", fence: expected });
      });

      it.each(REFUSED)("lease and renew refuse %s", async (_label, fence) => {
        const api = apiReturning(factory, fence);
        await expect(api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 })).resolves.toBeNull();
        await expect(
          api.renew({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, leaseSeconds: 300 }),
        ).resolves.toEqual({ outcome: "refused" });
      });
    });
  });

  it("returns null when lease reports o_found=false (no existence oracle)", async () => {
    const { sql } = recordingSql(async () => [{ o_found: false }]);
    const api = createJobApi({ openSql: () => sql })!;
    await expect(api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 })).resolves.toBeNull();
  });

  it("maps renew / abort / retarget closed outcomes", async () => {
    const { sql, calls } = recordingSql(async (call) => {
      if (call.sql.includes("renew_parse_lease_v1")) {
        return [{ o_outcome: "renewed", o_expires_at: new Date("2026-11-21T12:00:00.000Z"), o_fence: "4" }];
      }
      if (call.sql.includes("abort_parse_job_v1")) {
        return [{ o_outcome: "refused", o_status: null }];
      }
      if (call.sql.includes("retarget_extract_job_v1")) {
        return [{ o_outcome: "retargeted", o_executor: "local_box", o_status: "queued", o_fence: 5 }];
      }
      return [];
    });
    const api = createJobApi({ openSql: () => sql })!;
    await expect(
      api.renew({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, leaseSeconds: 300 }),
    ).resolves.toEqual({ outcome: "renewed", expiresAt: "2026-11-21T12:00:00.000Z", fence: 4 });
    await expect(
      api.abort({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, reason: "object_missing" }),
    ).resolves.toEqual({ outcome: "refused" });
    await expect(
      api.retarget({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, reason: "no_text_layer" }),
    ).resolves.toEqual({ outcome: "retargeted" });
    expect(calls.some((c) => c.sql.includes("renew_parse_lease_v1"))).toBe(true);
    expect(calls.some((c) => c.sql.includes("abort_parse_job_v1"))).toBe(true);
    expect(calls.some((c) => c.sql.includes("retarget_extract_job_v1"))).toBe(true);
  });

  it("complete maps artifacts to SQL keys and returns closed outcomes", async () => {
    const { sql, calls } = recordingSql(async () => [{ o_outcome: "completed", o_artifact_count: 1, o_event_id: JOB }]);
    const api = createJobApi({ openSql: () => sql })!;
    await expect(
      api.complete({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "t",
        fence: 3,
        sourceVersionId: VERSION,
        stage: "extract",
        indexGeneration: 1,
        artifacts: [{ artifactIndex: 0, bodyText: "hello", locator: { page: 1 }, confidence: 0.9 }],
        notes: ["n1"],
        confidence: 0.8,
      }),
    ).resolves.toEqual({ outcome: "completed", artifactCount: 1 });
    // complete_parse_job_v1 types p_artifacts and p_notes as jsonb (20261120212000:454-455). Both
    // go as JSON text cast through `text`: with a bare `::jsonb` the driver sees a jsonb parameter
    // and JSON-encodes the already-encoded string, so SQL receives a jsonb string scalar and the
    // function raises 22023. `::text::jsonb` keeps the parameter text, whatever the driver infers.
    const artifactsArg = calls[0]?.values[7];
    const notesArg = calls[0]?.values[8];
    expect(typeof artifactsArg).toBe("string");
    expect(typeof notesArg).toBe("string");
    expect(JSON.parse(artifactsArg as string)).toEqual([
      { artifact_index: 0, body_text: "hello", locator: { page: 1 }, confidence: 0.9 },
    ]);
    expect(JSON.parse(notesArg as string)).toEqual(["n1"]);
    expect(calls[0]?.sql).toContain("$8::text::jsonb");
    expect(calls[0]?.sql).toContain("$9::text::jsonb");
  });

  it("maps SQL 42501 to refused without leaking postgres detail", async () => {
    const err = Object.assign(new Error("job not available postgres://inner-host:5432/prod"), { code: "42501" });
    const { sql } = recordingSql(async () => {
      throw err;
    });
    const api = createJobApi({ openSql: () => sql })!;
    const outcome = await api.complete({
      credential: TOKEN,
      jobId: JOB,
      leaseToken: "t",
      fence: 3,
      sourceVersionId: VERSION,
      stage: "extract",
      indexGeneration: 1,
      artifacts: [{ artifactIndex: 0, bodyText: "x" }],
      notes: [],
      confidence: null,
    });
    expect(outcome).toEqual({ outcome: "refused" });
    expect(JSON.stringify(outcome)).not.toMatch(/postgres:\/\/|inner-host/i);
  });

  // Audit 2026-12-21: a payload complete_parse_job_v1 cannot store fails the same way on every
  // attempt, so it is a named content rejection (the loop aborts quality_failed), not a throw that the
  // lease reclaim retries until the attempt cap.
  describe("complete: deterministic data faults versus transient errors", () => {
    const completeArgs = {
      credential: TOKEN,
      jobId: JOB,
      leaseToken: "t",
      fence: 3,
      sourceVersionId: VERSION,
      stage: "extract" as const,
      indexGeneration: 1,
      artifacts: [{ artifactIndex: 0, bodyText: "x" }],
      notes: [],
      confidence: null,
    };

    it.each([
      ["22P05", "NUL in jsonb text (untranslatable character)"],
      ["22P02", "malformed jsonb (a lone surrogate)"],
      ["22003", "artifact_index out of integer range"],
      ["22023", "the RPC refused the artifact set"],
      ["23514", "the artifact home's CHECK (body_text length)"],
    ])("maps %s (%s) to rejected without leaking postgres detail", async (code) => {
      const err = Object.assign(new Error("bad row postgres://inner-host:5432/prod DETAIL: body_text"), { code });
      const { sql } = recordingSql(async () => {
        throw err;
      });
      const api = createJobApi({ openSql: () => sql })!;
      const outcome = await api.complete(completeArgs);
      expect(outcome).toEqual({ outcome: "rejected" });
      expect(JSON.stringify(outcome)).not.toMatch(/postgres:\/\/|inner-host|DETAIL|body_text/i);
    });

    it.each(["40001", "40P01", "57014", "08006", "53300", "55000", "XX000"])(
      "still throws %s: it can succeed on a later attempt",
      async (code) => {
        const err = Object.assign(new Error("transient"), { code });
        const { sql } = recordingSql(async () => {
          throw err;
        });
        const api = createJobApi({ openSql: () => sql })!;
        await expect(api.complete(completeArgs)).rejects.toBe(err);
      },
    );
  });

  it("objectRefForLease maps found/false rows", async () => {
    const found = recordingSql(async () => [
      { o_found: true, o_object_ref: "org/key.pdf", o_content_hash: CONTENT_HASH, o_data_class: "internal", o_executor: "local_box" },
    ]);
    const miss = recordingSql(async () => [{ o_found: false }]);
    const apiFound = createJobApi({ openSql: () => found.sql })!;
    const apiMiss = createJobApi({ openSql: () => miss.sql })!;
    await expect(
      apiFound.objectRefForLease({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 1 }),
    ).resolves.toEqual({ found: true, objectRef: "org/key.pdf", contentHash: CONTENT_HASH, dataClass: "internal", executor: "local_box" });
    await expect(
      apiMiss.objectRefForLease({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 1 }),
    ).resolves.toEqual({ found: false });
  });

  it("a row without the recorded hash is refused by both lookups, never handed on unchecked (#613)", async () => {
    const lease = { jobId: JOB, leaseToken: "t", fence: 1 };
    for (const o_content_hash of [undefined, null, ""]) {
      const { sql } = recordingSql(async () => [
        { o_found: true, o_object_ref: "org/key.pdf", o_content_hash, o_data_class: "internal", o_executor: "local_box" },
      ]);
      await expect(
        createJobApi({ openSql: () => sql })!.objectRefForLease({ credential: TOKEN, ...lease }),
      ).resolves.toEqual({ found: false });
      await expect(
        lookupObjectRefByTokenHash({ openSql: () => sql }, { tokenHash: DIGEST, ...lease }),
      ).resolves.toEqual({ found: false });
    }
  });

  it("dispatchOutboxEvents hashes the credential and maps counts (#99)", async () => {
    const { sql, calls } = recordingSql(async () => [
      { o_processed: 3, o_enqueued: 2, o_skipped: 1 },
    ]);
    await expect(
      dispatchOutboxEvents({ openSql: () => sql }, { credential: TOKEN, limit: 16 }),
    ).resolves.toEqual({ processed: 3, enqueued: 2, skipped: 1 });
    expect(calls[0]?.sql).toContain("job_api.dispatch_outbox_v1");
    expect(calls[0]?.values[0]).toBe(DIGEST);
    expect(calls[0]?.values[1]).toBe(16);
    expect(calls[0]?.values).not.toContain(TOKEN);
  });

  it("dispatchOutboxEvents returns null when JOB_DB is unbound", async () => {
    await expect(dispatchOutboxEvents({}, { credential: TOKEN })).resolves.toBeNull();
  });

  it("createIndexJobApi writeChunks hashes the credential and maps snake chunk keys (T-113)", async () => {
    const { sql, calls } = recordingSql(async () => [
      { o_outcome: "completed", o_chunk_count: 1, o_vector_count: 1, o_event_id: EVENT },
    ]);
    const api = createIndexJobApi({ openSql: () => sql })!;
    await expect(
      api.writeChunks({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "lease",
        fence: 2,
        sourceVersionId: VERSION,
        indexGeneration: 1,
        embeddingIndexId: "55555555-5555-4555-8555-555555555555",
        chunks: [
          {
            chunkIndex: 0,
            bodyText: "synthetic chunk",
            chunkId: "66666666-6666-4666-8666-666666666666",
            embedding: [0.1, 0.2],
          },
        ],
      }),
    ).resolves.toEqual({
      outcome: "completed",
      chunkCount: 1,
      vectorCount: 1,
      eventId: EVENT,
    });
    expect(calls[0]?.sql).toContain("job_api.write_chunks_v1");
    expect(calls[0]?.values[0]).toBe(DIGEST);
    expect(calls[0]?.values).not.toContain(TOKEN);
    expect(JSON.stringify(calls[0]?.values)).toContain("chunk_index");
    expect(JSON.stringify(calls[0]?.values)).toContain("body_text");
  });

  describe("writeChunks: deterministic data faults versus transient errors (audit 2026-12-21)", () => {
    const writeArgs = {
      credential: TOKEN,
      jobId: JOB,
      leaseToken: "lease",
      fence: 2,
      sourceVersionId: VERSION,
      indexGeneration: 1,
      embeddingIndexId: null,
      chunks: [{ chunkIndex: 0, bodyText: "synthetic chunk" }],
    };

    it.each([
      ["22P05", "NUL in chunk text"],
      ["22P02", "malformed jsonb"],
      ["22003", "a number out of range"],
      ["22023", "the RPC refused the chunk set"],
      ["23514", "a chunk CHECK or the RPC's class / generation guard"],
    ])("maps %s (%s) to rejected without leaking postgres detail", async (code) => {
      const err = Object.assign(new Error("bad row postgres://inner-host:5432/prod DETAIL: body_text"), { code });
      const { sql } = recordingSql(async () => {
        throw err;
      });
      const api = createIndexJobApi({ openSql: () => sql })!;
      const outcome = await api.writeChunks(writeArgs);
      expect(outcome).toEqual({ outcome: "rejected" });
      expect(JSON.stringify(outcome)).not.toMatch(/postgres:\/\/|inner-host|DETAIL|body_text/i);
    });

    it("still maps 42501 to refused", async () => {
      const { sql } = recordingSql(async () => {
        throw Object.assign(new Error("denied"), { code: "42501" });
      });
      const api = createIndexJobApi({ openSql: () => sql })!;
      await expect(api.writeChunks(writeArgs)).resolves.toEqual({ outcome: "refused" });
    });

    it("maps TR001, and no message text, to class_raised (#941)", async () => {
      const raise = async (code: string) => {
        const { sql } = recordingSql(async () => {
          throw Object.assign(new Error("the data class was raised while the job was running"), { code });
        });
        return createIndexJobApi({ openSql: () => sql })!.writeChunks(writeArgs);
      };
      await expect(raise("TR001")).resolves.toEqual({ outcome: "class_raised" });
      await expect(raise("23514")).resolves.toEqual({ outcome: "rejected" });
    });

    it.each(["40001", "40P01", "57014", "08006", "53300", "55000", "XX000"])(
      "still throws %s: it can succeed on a later attempt",
      async (code) => {
        const err = Object.assign(new Error("transient"), { code });
        const { sql } = recordingSql(async () => {
          throw err;
        });
        const api = createIndexJobApi({ openSql: () => sql })!;
        await expect(api.writeChunks(writeArgs)).rejects.toBe(err);
      },
    );
  });

  it.each([
    ["released", { outcome: "released" }],
    ["failed", { outcome: "failed" }],
    ["refused", { outcome: "refused" }],
    [undefined, { outcome: "refused" }],
  ])("createIndexJobApi release maps %s (#552)", async (answer, expected) => {
    const { sql, calls } = recordingSql(async () => (answer === undefined ? [] : [{ o_outcome: answer }]));
    await expect(
      createIndexJobApi({ openSql: () => sql })!.release({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "lease-token-1",
        fence: 3,
        reason: "embedding_route_unavailable",
      }),
    ).resolves.toEqual(expected);
    expect(calls[0]?.sql).toContain("job_api.release_index_job_v1");
    expect(calls[0]?.values).toEqual([DIGEST, JOB, "lease-token-1", 3, "embedding_route_unavailable"]);
  });

  it("createIndexJobApi release hands the booked-failure reason to SQL unchanged (#703 E2)", async () => {
    const { sql, calls } = recordingSql(async () => [{ o_outcome: "released" }]);
    await createIndexJobApi({ openSql: () => sql })!.release({
      credential: TOKEN,
      jobId: JOB,
      leaseToken: "lease-token-1",
      fence: 3,
      reason: "embedding_provider_error",
    });
    expect(calls[0]?.values).toEqual([DIGEST, JOB, "lease-token-1", 3, "embedding_provider_error"]);
  });

  describe("createEmbeddingIndexReader (#552)", () => {
    const LEASE = { credential: TOKEN, jobId: JOB, leaseToken: "lease-token-1", fence: 3 };
    const ROW = {
      o_found: true,
      o_data_class: "internal",
      o_index_id: "55555555-5555-4555-8555-555555555555",
      o_index_key: "corpus",
      o_provider_key: "workers_ai",
      o_model: "@cf/baai/bge-m3",
      o_dimensions: 1024,
      o_metric: "cosine",
      o_generation: 1,
      o_cleared_for: ["public", "internal"],
    };

    it("sends the digest and maps the active indexes with the version's class", async () => {
      const { sql, calls } = recordingSql(async () => [ROW]);
      await expect(createEmbeddingIndexReader({ openSql: () => sql })!.embeddingIndexesForLease(LEASE)).resolves.toEqual({
        found: true,
        dataClass: "internal",
        indexes: [
          {
            id: ROW.o_index_id,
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
      });
      expect(calls[0]?.sql).toContain("job_api.embedding_indexes_for_lease_v1");
      expect(calls[0]?.values).toEqual([DIGEST, JOB, "lease-token-1", 3]);
    });

    it("reads a live lease with no active index as an empty list", async () => {
      const { sql } = recordingSql(async () => [{ o_found: true, o_data_class: "internal", o_index_id: null }]);
      await expect(createEmbeddingIndexReader({ openSql: () => sql })!.embeddingIndexesForLease(LEASE)).resolves.toEqual({
        found: true,
        dataClass: "internal",
        indexes: [],
      });
    });

    it.each([
      ["no row", []],
      ["a refused lease", [{ o_found: false }]],
    ])("answers found: false for %s", async (_name, rows) => {
      const { sql } = recordingSql(async () => rows);
      await expect(createEmbeddingIndexReader({ openSql: () => sql })!.embeddingIndexesForLease(LEASE)).resolves.toEqual({ found: false });
    });

    it.each([
      ["class", { ...ROW, o_data_class: "secret" }],
      ["index row", { ...ROW, o_dimensions: "1024" }],
    ])("throws on an unreadable %s rather than reading it as no index", async (_name, row) => {
      const { sql } = recordingSql(async () => [row]);
      await expect(createEmbeddingIndexReader({ openSql: () => sql })!.embeddingIndexesForLease(LEASE)).rejects.toThrow();
    });
  });

  it("createIndexJobApi artifactsForLease maps found rows", async () => {
    const { sql } = recordingSql(async () => [
      {
        o_found: true,
        o_artifact_index: 0,
        o_body_text: "extract text",
        o_locator: { page: 1 },
      },
    ]);
    const api = createIndexJobApi({ openSql: () => sql })!;
    await expect(
      api.artifactsForLease({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 1 }),
    ).resolves.toEqual({
      found: true,
      artifacts: [{ artifactIndex: 0, bodyText: "extract text", locator: { page: 1 } }],
    });
  });

  it("createPublishJobApi publishVersion hashes the credential and maps published (T-113)", async () => {
    const publishedAt = new Date("2026-11-24T12:00:00.000Z");
    const { sql, calls } = recordingSql(async () => [
      {
        o_outcome: "published",
        o_source_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        o_source_version_id: VERSION,
        o_previous_version_id: null,
        o_published_at: publishedAt,
        o_event_id: EVENT,
      },
    ]);
    const api = createPublishJobApi({ openSql: () => sql })!;
    await expect(
      api.publishVersion({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "lease",
        fence: 2,
        sourceVersionId: VERSION,
        indexGeneration: 1,
      }),
    ).resolves.toEqual({
      outcome: "published",
      sourceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      sourceVersionId: VERSION,
      previousVersionId: null,
      publishedAt: publishedAt.toISOString(),
      eventId: EVENT,
    });
    expect(calls[0]?.sql).toContain("job_api.publish_version_v1");
    expect(calls[0]?.values[0]).toBe(DIGEST);
    expect(calls[0]?.values).not.toContain(TOKEN);
  });

  it("createPublishJobApi maps already_published and 42501 to refused/already", async () => {
    const already = recordingSql(async () => [
      {
        o_outcome: "already_published",
        o_source_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        o_source_version_id: VERSION,
        o_previous_version_id: null,
        o_published_at: null,
        o_event_id: null,
      },
    ]);
    const apiAlready = createPublishJobApi({ openSql: () => already.sql })!;
    await expect(
      apiAlready.publishVersion({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "t",
        fence: 1,
        sourceVersionId: VERSION,
        indexGeneration: 1,
      }),
    ).resolves.toEqual({
      outcome: "already_published",
      sourceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      sourceVersionId: VERSION,
      previousVersionId: null,
    });

    const refused = recordingSql(async () => {
      const err = Object.assign(new Error("denied"), { code: "42501" });
      throw err;
    });
    const apiRefused = createPublishJobApi({ openSql: () => refused.sql })!;
    await expect(
      apiRefused.publishVersion({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "t",
        fence: 1,
        sourceVersionId: VERSION,
        indexGeneration: 1,
      }),
    ).resolves.toEqual({ outcome: "refused" });
  });
});

// Follow-up to #357 N3 (#371, #372): a failure to close the client must not replace the result.
// lease, complete, abort and dispatch may already have committed, and a reported failure invites
// a duplicate retry.
describe("job-db — a failure to close the client", () => {
  const CLOSE_ERROR = "socket closed postgres://inner-host:5432/prod";

  function closeFails(sql: JobSql): void {
    sql.end = async () => {
      throw new Error(CLOSE_ERROR);
    };
  }

  function spyErrors() {
    return vi.spyOn(console, "error").mockImplementation(() => undefined);
  }

  function expectQuietClose(errors: ReturnType<typeof spyErrors>, label: string, times = 1): void {
    expect(errors).toHaveBeenCalledTimes(times);
    for (const args of errors.mock.calls) expect(args).toEqual([label, { step: "end" }]);
    // The close error's text is not logged (it can carry connection detail).
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/socket closed|inner-host/);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("createJobApi lease still returns the leased job", async () => {
    const { sql } = recordingSql(async () => [
      {
        o_found: true,
        o_job_id: JOB,
        o_organisation_id: ORG,
        o_source_version_id: VERSION,
        o_stage: "extract",
        o_executor: "local_box",
        o_parser_generation: "v1",
        o_index_generation: 1,
        o_data_class: "internal",
        o_lease_token: "lease-token-1",
        o_fence: "3",
        o_attempt: 2,
      },
    ]);
    closeFails(sql);
    const errors = spyErrors();
    const api = createJobApi({ openSql: () => sql })!;
    await expect(api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 })).resolves.toMatchObject({
      jobId: JOB,
      leaseToken: "lease-token-1",
      fence: 3,
    });
    expectQuietClose(errors, "job api client close failed");
  });

  it("createJobApi complete and abort still return their committed outcomes", async () => {
    const { sql } = recordingSql(async (call) =>
      call.sql.includes("abort_parse_job_v1")
        ? [{ o_outcome: "aborted" }]
        : [{ o_outcome: "completed", o_artifact_count: 1, o_event_id: EVENT }],
    );
    closeFails(sql);
    const errors = spyErrors();
    const api = createJobApi({ openSql: () => sql })!;
    await expect(
      api.complete({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "t",
        fence: 3,
        sourceVersionId: VERSION,
        stage: "extract",
        indexGeneration: 1,
        artifacts: [{ artifactIndex: 0, bodyText: "hello" }],
        notes: [],
        confidence: null,
      }),
    ).resolves.toEqual({ outcome: "completed", artifactCount: 1 });
    await expect(
      api.abort({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, reason: "object_missing" }),
    ).resolves.toEqual({ outcome: "aborted" });
    expectQuietClose(errors, "job api client close failed", 2);
  });

  it("dispatchOutboxEvents still returns the dispatched counts", async () => {
    const { sql } = recordingSql(async () => [{ o_processed: 3, o_enqueued: 2, o_skipped: 1 }]);
    closeFails(sql);
    const errors = spyErrors();
    await expect(dispatchOutboxEvents({ openSql: () => sql }, { credential: TOKEN })).resolves.toEqual({
      processed: 3,
      enqueued: 2,
      skipped: 1,
    });
    expectQuietClose(errors, "outbox dispatch client close failed");
  });

  it("createIndexJobApi writeChunks still returns the completed write", async () => {
    const { sql } = recordingSql(async () => [
      { o_outcome: "completed", o_chunk_count: 1, o_vector_count: 1, o_event_id: EVENT },
    ]);
    closeFails(sql);
    const errors = spyErrors();
    const api = createIndexJobApi({ openSql: () => sql })!;
    await expect(
      api.writeChunks({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "lease",
        fence: 2,
        sourceVersionId: VERSION,
        indexGeneration: 1,
        embeddingIndexId: "55555555-5555-4555-8555-555555555555",
        chunks: [
          {
            chunkIndex: 0,
            bodyText: "synthetic chunk",
            chunkId: "66666666-6666-4666-8666-666666666666",
            embedding: [0.1, 0.2],
          },
        ],
      }),
    ).resolves.toEqual({ outcome: "completed", chunkCount: 1, vectorCount: 1, eventId: EVENT });
    expectQuietClose(errors, "index job api client close failed");
  });

  it("createPublishJobApi publishVersion still returns the publish", async () => {
    const { sql } = recordingSql(async () => [
      {
        o_outcome: "published",
        o_source_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        o_source_version_id: VERSION,
        o_previous_version_id: null,
        o_published_at: new Date("2026-11-24T12:00:00.000Z"),
        o_event_id: EVENT,
      },
    ]);
    closeFails(sql);
    const errors = spyErrors();
    const api = createPublishJobApi({ openSql: () => sql })!;
    await expect(
      api.publishVersion({
        credential: TOKEN,
        jobId: JOB,
        leaseToken: "lease",
        fence: 2,
        sourceVersionId: VERSION,
        indexGeneration: 1,
      }),
    ).resolves.toMatchObject({ outcome: "published", sourceVersionId: VERSION, eventId: EVENT });
    expectQuietClose(errors, "publish job api client close failed");
  });

  it("lookupObjectRefByTokenHash still returns found: true", async () => {
    const { sql } = recordingSql(async () => [
      { o_found: true, o_object_ref: "org/key.pdf", o_content_hash: CONTENT_HASH, o_data_class: "internal", o_executor: "local_box" },
    ]);
    closeFails(sql);
    const errors = spyErrors();
    await expect(
      lookupObjectRefByTokenHash({ openSql: () => sql }, { tokenHash: DIGEST, jobId: JOB, leaseToken: "t", fence: 1 }),
    ).resolves.toEqual({ found: true, objectRef: "org/key.pdf", contentHash: CONTENT_HASH, dataClass: "internal", executor: "local_box" });
    expectQuietClose(errors, "object ref lookup client close failed");
  });

  // #402 N1: renew and retarget, and the index and publish lease/abort, on each of the three
  // withSql copies (createJobApi, createIndexJobApi, createPublishJobApi).
  describe("lease, renew, abort and retarget on each job API", () => {
    const LEASE_ROW = {
      o_found: true,
      o_job_id: JOB,
      o_organisation_id: ORG,
      o_source_version_id: VERSION,
      o_stage: "extract",
      o_executor: "local_box",
      o_parser_generation: "v1",
      o_index_generation: 1,
      o_data_class: "internal",
      o_lease_token: "lease-token-1",
      o_fence: "3",
      o_attempt: 2,
    };

    function committedSql(): JobSql {
      const { sql } = recordingSql(async (call) => {
        if (call.sql.includes("lease_parse_job_v1")) return [LEASE_ROW];
        if (call.sql.includes("renew_parse_lease_v1")) {
          return [{ o_outcome: "renewed", o_expires_at: new Date("2026-11-21T12:00:00.000Z"), o_fence: "4" }];
        }
        if (call.sql.includes("abort_parse_job_v1")) return [{ o_outcome: "aborted" }];
        if (call.sql.includes("retarget_extract_job_v1")) return [{ o_outcome: "retargeted" }];
        return [];
      });
      closeFails(sql);
      return sql;
    }

    // The lease, renew and abort every job API shares; each port takes the same arguments.
    type LeaseRenewAbort = Pick<NonNullable<ReturnType<typeof createJobApi>>, "lease" | "renew" | "abort">;
    type Factory = (deps: { openSql: () => JobSql }) => LeaseRenewAbort | null;

    const FACTORIES: [string, Factory, string][] = [
      ["createJobApi", createJobApi, "job api"],
      ["createIndexJobApi", createIndexJobApi, "index job api"],
      ["createPublishJobApi", createPublishJobApi, "publish job api"],
    ];
    const METHODS: [string, (api: LeaseRenewAbort) => Promise<unknown>, Record<string, unknown>][] = [
      [
        "lease",
        (api) => api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 }),
        { jobId: JOB, leaseToken: "lease-token-1", fence: 3 },
      ],
      [
        "renew",
        (api) => api.renew({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, leaseSeconds: 300 }),
        { outcome: "renewed", expiresAt: "2026-11-21T12:00:00.000Z", fence: 4 },
      ],
      [
        "abort",
        (api) => api.abort({ credential: TOKEN, jobId: JOB, leaseToken: "t", fence: 3, reason: "object_missing" }),
        { outcome: "aborted" },
      ],
    ];

    const cases: {
      name: string;
      label: string;
      call: (sql: JobSql) => Promise<unknown>;
      expected: Record<string, unknown>;
    }[] = [
      ...FACTORIES.flatMap(([factoryName, factory, label]) =>
        METHODS.map(([method, run, expected]) => ({
          name: `${factoryName} ${method}`,
          label,
          call: (sql: JobSql) => run(factory({ openSql: () => sql })!),
          expected,
        })),
      ),
      {
        name: "createJobApi retarget",
        label: "job api",
        call: (sql) =>
          createJobApi({ openSql: () => sql })!.retarget({
            credential: TOKEN,
            jobId: JOB,
            leaseToken: "t",
            fence: 3,
            reason: "no_text_layer",
          }),
        expected: { outcome: "retargeted" },
      },
    ];

    it.each(cases)("$name still returns its committed outcome", async ({ label, call, expected }) => {
      const errors = spyErrors();
      await expect(call(committedSql())).resolves.toMatchObject(expected);
      expectQuietClose(errors, `${label} client close failed`);
    });
  });

  it("does not replace the query's own error", async () => {
    const { sql } = recordingSql(async () => {
      throw new Error("lease_parse_job_v1: connection reset");
    });
    closeFails(sql);
    const errors = spyErrors();
    const api = createJobApi({ openSql: () => sql })!;
    await expect(api.lease({ credential: TOKEN, stage: "extract", leaseSeconds: 300 })).rejects.toThrow(
      "lease_parse_job_v1: connection reset",
    );
    expectQuietClose(errors, "job api client close failed");
  });

  it("lookupObjectRefByTokenHash passes the query's own error on when the close fails too (#550)", async () => {
    const { sql } = recordingSql(async () => {
      throw new Error("object_ref_for_lease_v1: connection reset");
    });
    closeFails(sql);
    const errors = spyErrors();
    await expect(
      lookupObjectRefByTokenHash({ openSql: () => sql }, { tokenHash: DIGEST, jobId: JOB, leaseToken: "t", fence: 1 }),
    ).rejects.toThrow("object_ref_for_lease_v1: connection reset");
    expectQuietClose(errors, "object ref lookup client close failed");
  });
});
