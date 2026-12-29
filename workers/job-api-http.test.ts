import { describe, expect, it } from "vitest";

import type { JobApiPort, LeaseRow } from "./ocr-pull";
import {
  handleJobAbort,
  handleJobComplete,
  handleJobLease,
  handleJobObjectUrl,
  handleJobRenew,
  jobApiUnavailableResponse,
  MAX_BODY_BYTES,
  type ObjectUrlMintBinding,
} from "./job-api-http";
import { createJobApi, digestWorkerCredential, lookupObjectRefByTokenHash, type JobSql } from "./job-db";
import { mintObjectUrl, SIGNED_URL_TTL_SECONDS } from "./mint-object-url";

const JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONTENT_HASH = "c".repeat(64);
const ORG = "11111111-1111-4111-8111-111111111111";
const VERSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN = "Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2";

function leaseRow(overrides: Partial<LeaseRow> = {}): LeaseRow {
  return {
    jobId: JOB,
    organisationId: ORG,
    sourceVersionId: VERSION,
    stage: "extract",
    executor: "local_box",
    parserGeneration: "v1",
    indexGeneration: 1,
    dataClass: "internal",
    leaseToken: "lease-1",
    fence: 2,
    attempt: 1,
    ...overrides,
  };
}

function fakeApi(overrides: Partial<JobApiPort> = {}): JobApiPort {
  return {
    lease: async () => leaseRow(),
    renew: async () => ({
      outcome: "renewed",
      expiresAt: "2026-11-21T12:00:00.000Z",
      fence: 3,
    }),
    objectRefForLease: async () => ({ found: false }),
    complete: async () => ({ outcome: "completed", artifactCount: 1 }),
    abort: async () => ({ outcome: "aborted" }),
    retarget: async () => ({ outcome: "retargeted" }),
    ...overrides,
  };
}

function post(path: string, body: unknown, auth?: string): Request {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json",
  });
  if (auth !== undefined) headers.set("authorization", auth);
  return new Request(`https://company1.terraoi.app${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe("job-api-http — box-facing /api/jobs surface (T-211 PR-3a)", () => {
  it("unbound JOB_DB answers 503 without naming hosts or pools", async () => {
    const response = jobApiUnavailableResponse();
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toMatch(/postgres:\/\/|pooler|hyperdrive|JOB_DB/i);
  });

  it("missing Bearer is 401", async () => {
    const api = fakeApi();
    const response = await handleJobLease(
      post("/api/jobs/lease", { stage: "extract", leaseSeconds: 300 }),
      api,
    );
    expect(response.status).toBe(401);
  });

  describe("every handler refuses a missing or non-Bearer Authorization with 401 before any call (T-211)", () => {
    const BAD_AUTH: { label: string; auth: string | undefined }[] = [
      { label: "no Authorization header", auth: undefined },
      { label: "a Basic scheme", auth: "Basic xyz" },
      { label: "a bare Bearer with no token", auth: "Bearer" },
      { label: "the raw token with no scheme", auth: TOKEN },
      // Pin each part of /^Bearer\s+(\S+)$/i (#359 follow-up): `^`, the required `\s+`, and `$` / `\S+`.
      { label: "Bearer after another scheme", auth: "Basic Bearer x" },
      { label: "Bearer glued to the token", auth: `Bearer${TOKEN}` },
      { label: "a lower-case Bearer glued to a token", auth: "Bearerx" },
      { label: "a token with a space in it", auth: "Bearer a b" },
    ];

    type Case = {
      route: string;
      body: unknown;
      call: (request: Request, api: JobApiPort, mint: ObjectUrlMintBinding) => Promise<Response>;
    };
    const ROUTES: Case[] = [
      {
        route: "lease",
        body: { stage: "extract", leaseSeconds: 300 },
        call: (request, api) => handleJobLease(request, api),
      },
      {
        route: "renew",
        body: { jobId: JOB, leaseToken: "t", fence: 1, leaseSeconds: 300 },
        call: (request, api) => handleJobRenew(request, api),
      },
      {
        route: "complete",
        body: {
          jobId: JOB,
          leaseToken: "t",
          fence: 1,
          sourceVersionId: VERSION,
          stage: "extract",
          indexGeneration: 1,
          artifacts: [{ artifactIndex: 0, bodyText: "hi" }],
          notes: [],
          confidence: null,
        },
        call: (request, api) => handleJobComplete(request, api),
      },
      {
        route: "abort",
        body: { jobId: JOB, leaseToken: "t", fence: 1, reason: "object_missing" },
        call: (request, api) => handleJobAbort(request, api),
      },
      {
        route: "object-url",
        body: { jobId: JOB, leaseToken: "lease-1", fence: 2 },
        call: (request, _api, mint) => handleJobObjectUrl(request, mint),
      },
    ];

    function recordingApi(calls: string[]): JobApiPort {
      const base = fakeApi();
      return {
        lease: async (args) => (calls.push("lease"), base.lease(args)),
        renew: async (args) => (calls.push("renew"), base.renew(args)),
        objectRefForLease: async (args) => (calls.push("objectRefForLease"), base.objectRefForLease(args)),
        complete: async (args) => (calls.push("complete"), base.complete(args)),
        abort: async (args) => (calls.push("abort"), base.abort(args)),
        retarget: async (args) => (calls.push("retarget"), base.retarget(args)),
      };
    }

    function recordingMint(calls: string[]): ObjectUrlMintBinding {
      return {
        mintObjectUrl: async () => {
          calls.push("mintObjectUrl");
          return { ok: true, url: "https://storage.example.test/object/sign/x", contentHash: CONTENT_HASH };
        },
      };
    }

    for (const { route, body, call } of ROUTES) {
      it(`${route} accepts a valid Bearer (control for the cases below)`, async () => {
        const calls: string[] = [];
        const response = await call(
          post(`/api/jobs/${route}`, body, `Bearer ${TOKEN}`),
          recordingApi(calls),
          recordingMint(calls),
        );
        expect(response.status).toBe(200);
        expect(calls).toHaveLength(1);
      });

      for (const { label, auth } of BAD_AUTH) {
        it(`${route} with ${label} is 401 and calls nothing`, async () => {
          const calls: string[] = [];
          const response = await call(
            post(`/api/jobs/${route}`, body, auth),
            recordingApi(calls),
            recordingMint(calls),
          );
          expect(response.status).toBe(401);
          expect(await bodyOf(response)).toEqual({ error: { code: "unauthorized" } });
          expect(calls).toEqual([]);
        });
      }
    }
  });

  it("lease returns found:true with the camelCase row the box client parses", async () => {
    const response = await handleJobLease(
      post(
        "/api/jobs/lease",
        { stage: "extract", leaseSeconds: 300 },
        `Bearer ${TOKEN}`,
      ),
      fakeApi(),
    );
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body).toMatchObject({
      found: true,
      jobId: JOB,
      organisationId: ORG,
      sourceVersionId: VERSION,
      stage: "extract",
      executor: "local_box",
      leaseToken: "lease-1",
      fence: 2,
      attempt: 1,
    });
  });

  it("lease with no work returns found:false", async () => {
    const response = await handleJobLease(
      post(
        "/api/jobs/lease",
        { stage: "extract", leaseSeconds: 300 },
        `Bearer ${TOKEN}`,
      ),
      fakeApi({ lease: async () => null }),
    );
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ found: false });
  });

  it("renew / complete / abort return closed outcomes", async () => {
    const api = fakeApi({
      renew: async () => ({ outcome: "refused" }),
      complete: async () => ({
        outcome: "already_completed",
        artifactCount: 2,
      }),
      abort: async () => ({ outcome: "refused" }),
    });
    const renew = await handleJobRenew(
      post(
        "/api/jobs/renew",
        { jobId: JOB, leaseToken: "t", fence: 1, leaseSeconds: 300 },
        `Bearer ${TOKEN}`,
      ),
      api,
    );
    expect(await bodyOf(renew)).toEqual({ outcome: "refused" });

    const complete = await handleJobComplete(
      post(
        "/api/jobs/complete",
        {
          jobId: JOB,
          leaseToken: "t",
          fence: 1,
          sourceVersionId: VERSION,
          stage: "extract",
          indexGeneration: 1,
          artifacts: [{ artifactIndex: 0, bodyText: "hi" }],
          notes: [],
          confidence: null,
        },
        `Bearer ${TOKEN}`,
      ),
      api,
    );
    expect(await bodyOf(complete)).toEqual({
      outcome: "already_completed",
      artifactCount: 2,
    });

    const abort = await handleJobAbort(
      post(
        "/api/jobs/abort",
        { jobId: JOB, leaseToken: "t", fence: 1, reason: "object_missing" },
        `Bearer ${TOKEN}`,
      ),
      api,
    );
    expect(await bodyOf(abort)).toEqual({ outcome: "refused" });
  });

  describe("a completion whose content the database refuses (#615, ADR-0005 §10f)", () => {
    const completion = (overrides: Record<string, unknown> = {}) =>
      post(
        "/api/jobs/complete",
        {
          jobId: JOB,
          leaseToken: "t",
          fence: 1,
          sourceVersionId: VERSION,
          stage: "extract",
          indexGeneration: 1,
          artifacts: [{ artifactIndex: 0, bodyText: "hi" }],
          notes: [],
          confidence: null,
          ...overrides,
        },
        `Bearer ${TOKEN}`,
      );
    const databaseFailing = (code: string) => {
      const query = async () => {
        throw Object.assign(new Error("bad row postgres://inner-host:5432/prod DETAIL: body_text"), { code });
      };
      return createJobApi({ openSql: () => Object.assign(query, { end: async () => undefined }) as unknown as JobSql })!;
    };

    it.each(["22P05", "22P02", "22003", "22023", "23514"])("%s is answered as rejected, with nothing else in the body", async (code) => {
      const response = await handleJobComplete(completion(), databaseFailing(code));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('{"outcome":"rejected"}');
    });

    it("a fault that may pass is still the generic 503", async () => {
      expect((await handleJobComplete(completion(), databaseFailing("40001"))).status).toBe(503);
    });

    it("a malformed request is still a 400 and never reaches the database", async () => {
      const response = await handleJobComplete(completion({ artifacts: "not a list" }), databaseFailing("23514"));
      expect(response.status).toBe(400);
      expect(await bodyOf(response)).toEqual({ error: { code: "malformed" } });
    });
  });

  it("malformed JSON body is 400 without echoing upstream detail", async () => {
    const response = await handleJobLease(
      new Request("https://company1.terraoi.app/api/jobs/lease", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: "{",
      }),
      fakeApi(),
    );
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toMatch(/SyntaxError|postgres/i);
  });
  it("refuses a lease length outside 60..1800 seconds before calling the database", async () => {
    let called = 0;
    const api = fakeApi({
      lease: async () => {
        called += 1;
        return null;
      },
    });
    for (const leaseSeconds of [0, 59, 1801, 30.5]) {
      const response = await handleJobLease(
        post(
          "/api/jobs/lease",
          { stage: "extract", leaseSeconds },
          `Bearer ${TOKEN}`,
        ),
        api,
      );
      expect(response.status).toBe(400);
    }
    expect(called).toBe(0);
  });

  it("maps database errors to safe answers and never echoes postgres text", async () => {
    const pgError = (code: string) =>
      Object.assign(new Error("boom at postgres://inner-host:5432/prod"), {
        code,
      });
    const cases: Array<[string, number, Record<string, unknown> | null]> = [
      ["22023", 400, null],
      ["42501", 200, { outcome: "refused" }],
      ["57P01", 503, null],
    ];
    for (const [code, status, body] of cases) {
      const api = fakeApi({
        renew: async () => {
          throw pgError(code);
        },
      });
      const response = await handleJobRenew(
        post(
          "/api/jobs/renew",
          { jobId: JOB, leaseToken: "t", fence: 1, leaseSeconds: 300 },
          `Bearer ${TOKEN}`,
        ),
        api,
      );
      expect(response.status).toBe(status);
      const text = await response.text();
      expect(text).not.toMatch(/postgres|inner-host/i);
      if (body !== null) expect(JSON.parse(text)).toEqual(body);
    }
  });

  it("accepts the longest result the database allows, in a script of three bytes per character", async () => {
    let stored = 0;
    // complete_parse_job_v1: 2,000,000 characters in one set, 100,000 in one artifact.
    const artifacts = Array.from({ length: 20 }, (_, artifactIndex) => ({
      artifactIndex,
      bodyText: "検".repeat(100_000),
      locator: { page: artifactIndex + 1 },
    }));
    const response = await handleJobComplete(
      post(
        "/api/jobs/complete",
        {
          jobId: JOB,
          leaseToken: "t",
          fence: 1,
          sourceVersionId: JOB,
          stage: "extract",
          indexGeneration: 1,
          artifacts,
        },
        `Bearer ${TOKEN}`,
      ),
      fakeApi({
        complete: async (args) => {
          stored = args.artifacts.length;
          return { outcome: "refused" };
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(stored).toBe(20);
  });

  it("refuses an oversized body with 413 before parsing it", async () => {
    const response = await handleJobComplete(
      new Request("https://company1.terraoi.app/api/jobs/complete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "content-length": String(MAX_BODY_BYTES + 1),
        },
        body: "{}",
      }),
      fakeApi(),
    );
    expect(response.status).toBe(413);
  });
});

/**
 * A renew request whose body arrives in `CHUNK`-byte pieces with no length the handler can trust,
 * and whose source records how many bytes were pulled and whether the reader cancelled it (#373 N1).
 */
const CHUNK = 64 * 1024;

function streamedRenew(
  text: string,
  extraHeaders: Record<string, string> = {},
): { request: Request; pulled: () => number; cancelled: () => boolean } {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + CHUNK));
      offset += CHUNK;
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("https://company1.terraoi.app/api/jobs/renew", {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body,
    duplex: "half",
  } as RequestInit);
  return {
    request,
    pulled: () => Math.min(offset, bytes.byteLength),
    cancelled: () => cancelled,
  };
}

describe("job-api-http — body cap while streaming (#373 N1)", () => {
  const renewJson = JSON.stringify({
    jobId: JOB,
    leaseToken: "t",
    fence: 1,
    leaseSeconds: 300,
  });

  it.each([
    ["no Content-Length", {}],
    ["a false, small Content-Length", { "content-length": "16" }],
  ])(
    "refuses a chunked body over the cap with %s as 413 and cancels the stream without reading it all",
    async (_label, length) => {
      let renewed = false;
      const streamed = streamedRenew(
        renewJson + " ".repeat(MAX_BODY_BYTES + 16 * CHUNK),
        length,
      );
      const response = await handleJobRenew(
        streamed.request,
        fakeApi({
          renew: async () => {
            renewed = true;
            return { outcome: "refused" };
          },
        }),
      );
      expect(response.status).toBe(413);
      expect(renewed).toBe(false);
      expect(streamed.cancelled()).toBe(true);
      expect(streamed.pulled()).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * CHUNK);
    },
  );

  it("accepts a chunked body of exactly the cap with no Content-Length", async () => {
    const streamed = streamedRenew(
      renewJson + " ".repeat(MAX_BODY_BYTES - renewJson.length),
    );
    const response = await handleJobRenew(streamed.request, fakeApi());
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toMatchObject({ outcome: "renewed" });
    expect(streamed.cancelled()).toBe(false);
  });
});

describe("job-api-http — object-url (#170)", () => {
  const URL_ONLY =
    "https://storage.example.test/object/sign/knowledge/org/key.pdf?token=abc";

  function mintStub(
    overrides: Partial<ObjectUrlMintBinding> = {},
  ): ObjectUrlMintBinding {
    return {
      mintObjectUrl: async () => ({ ok: true, url: URL_ONLY, contentHash: CONTENT_HASH }),
      ...overrides,
    };
  }

  it("forwards only the credential hash over the binding — never the raw Bearer token", async () => {
    let seen: unknown = null;
    const mint = mintStub({
      mintObjectUrl: async (args) => {
        seen = args;
        return { ok: true, url: URL_ONLY, contentHash: CONTENT_HASH };
      },
    });
    await handleJobObjectUrl(
      post(
        "/api/jobs/object-url",
        { jobId: JOB, leaseToken: "lease-1", fence: 2 },
        `Bearer ${TOKEN}`,
      ),
      mint,
    );
    expect(seen).toEqual({
      tokenHash: digestWorkerCredential(TOKEN),
      jobId: JOB,
      leaseToken: "lease-1",
      fence: 2,
    });
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
  });

  it("returns found:true with url and expiresInSeconds; URL appears only in the response body", async () => {
    const response = await handleJobObjectUrl(
      post(
        "/api/jobs/object-url",
        { jobId: JOB, leaseToken: "lease-1", fence: 2 },
        `Bearer ${TOKEN}`,
      ),
      mintStub(),
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain(URL_ONLY);
    expect(JSON.parse(bodyText)).toEqual({
      found: true,
      url: URL_ONLY,
      expiresInSeconds: SIGNED_URL_TTL_SECONDS,
      contentHash: CONTENT_HASH,
    });
    // No side-channel: headers must not echo the URL (#170 test).
    for (const [, value] of response.headers) {
      expect(value).not.toContain(URL_ONLY);
    }
  });

  it("maps a generic mint refusal to found:false with no existence signal", async () => {
    const response = await handleJobObjectUrl(
      post(
        "/api/jobs/object-url",
        { jobId: JOB, leaseToken: "lease-1", fence: 2 },
        `Bearer ${TOKEN}`,
      ),
      mintStub({ mintObjectUrl: async () => ({ ok: false }) }),
    );
    expect(await bodyOf(response)).toEqual({ found: false });
  });

  // #550. The two Workers deploy separately, so the answer must also be safe across versions.
  it("a temporary mint refusal is the same generic 503 as an unbound binding, whatever else it carries", async () => {
    // A newer extraction Worker might add a field. Nothing it sends may reach the box.
    const newer = { ok: false, temporary: true, reason: "denied" } as const;
    for (const refusal of [{ ok: false, temporary: true } as const, newer]) {
      const response = await handleJobObjectUrl(
        post(
          "/api/jobs/object-url",
          { jobId: JOB, leaseToken: "lease-1", fence: 2 },
          `Bearer ${TOKEN}`,
        ),
        mintStub({ mintObjectUrl: async () => refusal }),
      );
      const unbound = jobApiUnavailableResponse();
      expect(response.status).toBe(503);
      expect(await response.text()).toBe(await unbound.text());
      expect([...response.headers]).toEqual([...unbound.headers]);
    }
  });

  // #550, second answer: the handler, the mint and the lookup together; only the SQL client is a fake.
  async function objectUrlOverSql(query: () => Promise<Record<string, unknown>[]>): Promise<Response> {
    const sql = (async () => query()) as unknown as JobSql;
    sql.end = async () => undefined;
    return handleJobObjectUrl(
      post("/api/jobs/object-url", { jobId: JOB, leaseToken: "lease-1", fence: 2 }, `Bearer ${TOKEN}`),
      mintStub({
        mintObjectUrl: (args) =>
          mintObjectUrl(args, {}, { lookup: (_deps, lease) => lookupObjectRefByTokenHash({ openSql: () => sql }, lease) }),
      }),
    );
  }

  it("a lease query that throws is the generic 503, and the body says nothing about it", async () => {
    const response = await objectUrlOverSql(async () => {
      throw new Error("connect ECONNREFUSED synthetic-host:5432");
    });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(await jobApiUnavailableResponse().text());
  });

  it.each([[[]], [[{ o_found: false }]]])("a lease query that answers no row (%j) stays found: false", async (rows) => {
    const response = await objectUrlOverSql(async () => rows);
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ found: false });
  });

  it("a box may end a job because the file is not the one that was checked (#613)", async () => {
    let seen: string | null = null;
    const response = await handleJobAbort(
      post(
        "/api/jobs/abort",
        { jobId: JOB, leaseToken: "lease-1", fence: 2, reason: "content_hash_mismatch" },
        `Bearer ${TOKEN}`,
      ),
      fakeApi({ abort: async (args) => ((seen = args.reason), { outcome: "aborted" }) }),
    );
    expect(await bodyOf(response)).toEqual({ outcome: "aborted" });
    expect(seen).toBe("content_hash_mismatch");
  });

  it("a binding that throws is a safe 503, not a 500 carrying the error", async () => {
    const response = await handleJobObjectUrl(
      post(
        "/api/jobs/object-url",
        { jobId: JOB, leaseToken: "lease-1", fence: 2 },
        `Bearer ${TOKEN}`,
      ),
      mintStub({
        mintObjectUrl: async () => {
          throw new Error(
            "service terraoi-extraction not found at pooler.internal",
          );
        },
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/terraoi-extraction|pooler/);
  });

  it("refuses an oversized object-url body before calling the binding", async () => {
    let called = false;
    const response = await handleJobObjectUrl(
      post(
        "/api/jobs/object-url",
        { jobId: JOB, leaseToken: "x".repeat(MAX_BODY_BYTES), fence: 2 },
        `Bearer ${TOKEN}`,
      ),
      mintStub({
        mintObjectUrl: async () => {
          called = true;
          return { ok: false };
        },
      }),
    );
    expect(response.status).toBe(413);
    expect(called).toBe(false);
  });
});
