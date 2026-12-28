import { describe, expect, it } from "vitest";

import {
  createTenantContext,
  type TenantContext,
} from "@/contracts/tenant-context";
import type { TenantResolution } from "@/platform/tenancy/resolve-tenant-context";

import {
  handlePublishKnowledgeVersion,
  handleReclassCollection,
  handleReviewDecision,
  handleRevokeSource,
  handleSetSourceAuthority,
  type ReviewDeps,
} from "./review-handlers";
import type { ReviewRpcClient } from "./review-rpc";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a1";
const VERSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SOURCE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const DECISION_ID = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const COLLECTION = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const AUDIT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const ORIGIN = "https://company1.terraoi.test";

function context(): TenantContext {
  return createTenantContext({
    organisationId: ORG,
    host: "company1.terraoi.test",
    userId: USER,
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-23T00:00:00.000Z",
  });
}

function request(path: string, body: unknown, origin = ORIGIN): Request {
  return new Request(`https://company1.terraoi.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
    },
    body: JSON.stringify(body),
  });
}

function deps(overrides?: {
  resolution?: TenantResolution;
  token?: string | null;
  client?: Partial<ReviewRpcClient>;
}): ReviewDeps {
  const resolution: TenantResolution = overrides?.resolution ?? {
    ok: true,
    context: context(),
  };
  const client: ReviewRpcClient = {
    reviewDecision: async () => ({ ok: true, id: DECISION_ID }),
    publishKnowledgeVersion: async () => ({ ok: true, id: VERSION }),
    revokeSource: async () => ({ ok: true }),
    reclassCollection: async () => ({ ok: true, id: AUDIT_ID }),
    setSourceAuthority: async () => ({ ok: true, changed: true }),
    ...overrides?.client,
  };
  return {
    resolveContext: async () => resolution,
    accessToken: async () =>
      overrides?.token === undefined ? TOKEN : overrides.token,
    client,
  };
}

describe("review handlers", () => {
  it("approve decision returns the decision id, with the organisation from the context", async () => {
    let seenOrg: string | undefined;
    const d = deps({
      client: {
        reviewDecision: async (input) => {
          seenOrg = input.context.organisationId;
          return { ok: true, id: DECISION_ID };
        },
      },
    });
    const res = await handleReviewDecision(
      request("/api/knowledge/review/decision", {
        sourceVersionId: VERSION,
        decision: "approve",
      }),
      d,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ decisionId: DECISION_ID });
    expect(seenOrg).toBe(ORG);
  });

  it("refuses a body that names an organisation instead of quietly dropping it", async () => {
    let called = false;
    const d = deps({
      client: {
        reviewDecision: async () => {
          called = true;
          return { ok: true, id: DECISION_ID };
        },
      },
    });
    const res = await handleReviewDecision(
      request("/api/knowledge/review/decision", {
        sourceVersionId: VERSION,
        decision: "approve",
        organisationId: "22222222-2222-4222-8222-222222222222",
      }),
      d,
    );
    expect(res.status).toBe(400);
    expect(called).toBe(false);
  });

  it("sets the authority the reviewer chose, and refuses a value outside the list (#708)", async () => {
    const seen: unknown[] = [];
    const d = deps({
      client: {
        setSourceAuthority: async ({ context: { organisationId }, sourceVersionId, authority }) => {
          seen.push({ organisationId, sourceVersionId, authority });
          return { ok: true, changed: false };
        },
      },
    });
    const send = (authority: unknown) =>
      handleSetSourceAuthority(request("/api/knowledge/review/authority", { sourceVersionId: VERSION, authority }), d);
    const res = await send("vendor_manual");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: false });
    expect((await send("sop")).status).toBe(400);
    expect((await send(undefined)).status).toBe(400);
    expect(seen).toEqual([{ organisationId: ORG, sourceVersionId: VERSION, authority: "vendor_manual" }]);
  });

  it("bounds a reason to the 500 characters the database stores", async () => {
    const d = deps();
    const ok = await handleRevokeSource(
      request("/api/knowledge/review/revoke", {
        sourceId: VERSION,
        reason: "x".repeat(500),
      }),
      d,
    );
    expect(ok.status).toBe(200);
    const tooLong = await handleReviewDecision(
      request("/api/knowledge/review/decision", {
        sourceVersionId: VERSION,
        decision: "reject",
        reason: "x".repeat(501),
      }),
      d,
    );
    expect(tooLong.status).toBe(400);
  });

  it("refuses origin mismatch, missing session, and invalid bodies", async () => {
    const d = deps();
    const badOrigin = await handleReviewDecision(
      request(
        "/api/knowledge/review/decision",
        { sourceVersionId: VERSION, decision: "approve" },
        "https://evil.test",
      ),
      d,
    );
    expect(badOrigin.status).toBe(403);
    expect((await badOrigin.json()).error.code).toBe("origin_mismatch");

    const noSession = await handlePublishKnowledgeVersion(
      request("/api/knowledge/review/publish", { sourceVersionId: VERSION }),
      deps({ resolution: { ok: false, reason: "no_session" } }),
    );
    expect(noSession.status).toBe(401);

    const invalid = await handleRevokeSource(
      request("/api/knowledge/review/revoke", { sourceId: "nope" }),
      d,
    );
    expect(invalid.status).toBe(400);
  });

  it("maps RPC tenancy refusal to a safe 403 and publish/revoke succeed", async () => {
    const tenancy = await handleReviewDecision(
      request("/api/knowledge/review/decision", {
        sourceVersionId: VERSION,
        decision: "reject",
      }),
      deps({
        client: {
          reviewDecision: async () => ({
            ok: false,
            kind: "tenancy",
            message:
              "You do not have permission to perform this action in this workspace.",
          }),
        },
      }),
    );
    expect(tenancy.status).toBe(403);
    const tenancyBody = await tenancy.json();
    expect(tenancyBody.error.code).toBe("tenancy");
    expect(JSON.stringify(tenancyBody)).not.toContain("42501");

    const published = await handlePublishKnowledgeVersion(
      request("/api/knowledge/review/publish", { sourceVersionId: VERSION }),
      deps(),
    );
    expect(published.status).toBe(200);
    expect(await published.json()).toEqual({ sourceVersionId: VERSION });

    const revoked = await handleRevokeSource(
      request("/api/knowledge/review/revoke", {
        sourceId: SOURCE,
        reason: "stale",
      }),
      deps(),
    );
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ ok: true });
  });

  it("reclass returns the audit id, refuses origin/session, and never takes org from the body", async () => {
    let seenOrg: string | undefined;
    let seenClass: string | undefined;
    const d = deps({
      client: {
        reclassCollection: async (input) => {
          seenOrg = input.context.organisationId;
          seenClass = input.newDataClass;
          return { ok: true, id: AUDIT_ID };
        },
      },
    });
    const res = await handleReclassCollection(
      request("/api/knowledge/review/reclass", {
        collectionId: COLLECTION,
        newDataClass: "internal",
      }),
      d,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ auditId: AUDIT_ID });
    expect(seenOrg).toBe(ORG);
    expect(seenClass).toBe("internal");

    // Strict like the other three bodies: an organisation named in the body is refused, not stripped.
    seenOrg = undefined;
    const namesOrg = await handleReclassCollection(
      request("/api/knowledge/review/reclass", {
        collectionId: COLLECTION,
        newDataClass: "internal",
        organisationId: "22222222-2222-4222-8222-222222222222",
      }),
      d,
    );
    expect(namesOrg.status).toBe(400);
    expect((await namesOrg.json()).error.code).toBe("invalid_request");
    expect(seenOrg).toBeUndefined();

    const badOrigin = await handleReclassCollection(
      request(
        "/api/knowledge/review/reclass",
        { collectionId: COLLECTION, newDataClass: "internal" },
        "https://evil.test",
      ),
      deps(),
    );
    expect(badOrigin.status).toBe(403);
    expect((await badOrigin.json()).error.code).toBe("origin_mismatch");

    const noSession = await handleReclassCollection(
      request("/api/knowledge/review/reclass", { collectionId: COLLECTION, newDataClass: "public" }),
      deps({ resolution: { ok: false, reason: "no_session" } }),
    );
    expect(noSession.status).toBe(401);

    const invalid = await handleReclassCollection(
      request("/api/knowledge/review/reclass", { collectionId: "nope", newDataClass: "internal" }),
      deps(),
    );
    expect(invalid.status).toBe(400);
  });
});

type Handler = (request: Request, deps: ReviewDeps) => Promise<Response>;

const ROUTES: ReadonlyArray<{
  name: string;
  handler: Handler;
  path: string;
  body: Record<string, unknown>;
}> = [
  {
    name: "decision",
    handler: handleReviewDecision,
    path: "/api/knowledge/review/decision",
    body: { sourceVersionId: VERSION, decision: "approve" },
  },
  {
    name: "publish",
    handler: handlePublishKnowledgeVersion,
    path: "/api/knowledge/review/publish",
    body: { sourceVersionId: VERSION },
  },
  {
    name: "revoke",
    handler: handleRevokeSource,
    path: "/api/knowledge/review/revoke",
    body: { sourceId: SOURCE },
  },
  {
    name: "reclass",
    handler: handleReclassCollection,
    path: "/api/knowledge/review/reclass",
    body: { collectionId: COLLECTION, newDataClass: "internal" },
  },
  {
    name: "authority",
    handler: handleSetSourceAuthority,
    path: "/api/knowledge/review/authority",
    body: { sourceVersionId: VERSION, authority: "vendor_manual" },
  },
];

/** Deps whose client methods count calls, so a refusal can prove no RPC ran. */
function countingDeps(
  token?: string | null,
  resolution?: TenantResolution,
): {
  deps: ReviewDeps;
  calls: () => number;
} {
  let calls = 0;
  const d = deps({
    token,
    resolution,
    client: {
      reviewDecision: async () => {
        calls += 1;
        return { ok: true, id: DECISION_ID };
      },
      publishKnowledgeVersion: async () => {
        calls += 1;
        return { ok: true, id: VERSION };
      },
      revokeSource: async () => {
        calls += 1;
        return { ok: true };
      },
      reclassCollection: async () => {
        calls += 1;
        return { ok: true, id: AUDIT_ID };
      },
      setSourceAuthority: async () => {
        calls += 1;
        return { ok: true, changed: true };
      },
    },
  });
  return { deps: d, calls: () => calls };
}

function rawRequest(
  path: string,
  body: string,
  headers: Record<string, string>,
): Request {
  return new Request(`https://company1.terraoi.test${path}`, {
    method: "POST",
    headers,
    body,
  });
}

describe.each(ROUTES)("review $name refusals", ({ handler, path, body }) => {
  it("accepts the well-formed request (baseline for the refusals below)", async () => {
    const { deps: d, calls } = countingDeps();
    const res = await handler(request(path, body), d);
    expect(res.status).toBe(200);
    expect(calls()).toBe(1);
  });

  it("refuses a request with no Origin header as 403 origin_mismatch and never calls the client", async () => {
    const { deps: d, calls } = countingDeps();
    const res = await handler(
      rawRequest(path, JSON.stringify(body), {
        "content-type": "application/json",
      }),
      d,
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("origin_mismatch");
    expect(calls()).toBe(0);
  });

  it("refuses a text/plain body as 415 unsupported_media_type and never calls the client", async () => {
    const { deps: d, calls } = countingDeps();
    const res = await handler(
      rawRequest(path, JSON.stringify(body), {
        "content-type": "text/plain",
        origin: ORIGIN,
      }),
      d,
    );
    expect(res.status).toBe(415);
    expect((await res.json()).error.code).toBe("unsupported_media_type");
    expect(calls()).toBe(0);
  });

  it("refuses a declared Content-Length over 8 KiB as 413 and never calls the client", async () => {
    const { deps: d, calls } = countingDeps();
    const res = await handler(
      rawRequest(path, JSON.stringify(body), {
        "content-type": "application/json",
        "content-length": "8193",
        origin: ORIGIN,
      }),
      d,
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(calls()).toBe(0);
  });

  it("refuses an actual body over 8 KiB as 413 even without a declared length", async () => {
    const { deps: d, calls } = countingDeps();
    const oversized = JSON.stringify({ ...body, pad: "x".repeat(8_192) });
    const res = await handler(
      rawRequest(path, oversized, {
        "content-type": "application/json",
        origin: ORIGIN,
      }),
      d,
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(calls()).toBe(0);
  });

  it("refuses a multibyte body over 8 KiB in bytes (but not in UTF-16 units) as 413 without a declared length", async () => {
    const { deps: d, calls } = countingDeps();
    // "é" is one UTF-16 unit but two UTF-8 bytes: the limit is in bytes, not string length.
    const oversized = JSON.stringify({ ...body, pad: "é".repeat(4_200) });
    expect(oversized.length).toBeLessThanOrEqual(8_192);
    expect(new TextEncoder().encode(oversized).byteLength).toBeGreaterThan(8_192);
    const res = await handler(
      rawRequest(path, oversized, {
        "content-type": "application/json",
        origin: ORIGIN,
      }),
      d,
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(calls()).toBe(0);
  });

  it("refuses a body that names an organisation (or any extra key) as 400 invalid_request and never calls the client", async () => {
    const { deps: d, calls } = countingDeps();
    const res = await handler(
      request(path, { ...body, organisationId: "22222222-2222-4222-8222-222222222222" }),
      d,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
    expect(calls()).toBe(0);
  });

  it("accepts a body of exactly 8 KiB, declared and actual, so the limit is not tighter", async () => {
    const { deps: d, calls } = countingDeps();
    const json = JSON.stringify(body);
    // Trailing whitespace is valid JSON and keeps the strict schemas happy.
    const atLimit = json + " ".repeat(8_192 - json.length);
    expect(atLimit.length).toBe(8_192);
    const res = await handler(
      rawRequest(path, atLimit, {
        "content-type": "application/json",
        "content-length": "8192",
        origin: ORIGIN,
      }),
      d,
    );
    expect(res.status).toBe(200);
    expect(calls()).toBe(1);
  });

  it.each([
    ["a null", null],
    ["an empty", ""],
    ["a whitespace-only", "   "],
  ])(
    "refuses %s access token as 401 unauthorized and never calls the client",
    async (_label, token) => {
      const { deps: d, calls } = countingDeps(token);
      const res = await handler(request(path, body), d);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe("unauthorized");
      expect(calls()).toBe(0);
    },
  );
});

/** The two routes whose bodies carry free text, so a multibyte body can still parse. */
const REASON_ROUTES = ROUTES.filter(
  (route) => route.name === "decision" || route.name === "revoke",
);

describe.each(REASON_ROUTES)("review $name body limit counts UTF-8 bytes", ({ handler, path, body }) => {
  /** A JSON body with a multibyte reason, padded with JSON whitespace to exactly `bytes` UTF-8 bytes. */
  function multibyteBody(bytes: number): string {
    const json = JSON.stringify({ ...body, reason: "é".repeat(500) });
    const size = new TextEncoder().encode(json).byteLength;
    return json + " ".repeat(bytes - size);
  }

  it("accepts a multibyte body of exactly 8 KiB in bytes", async () => {
    const { deps: d, calls } = countingDeps();
    const atLimit = multibyteBody(8_192);
    expect(new TextEncoder().encode(atLimit).byteLength).toBe(8_192);
    expect(atLimit.length).toBeLessThan(8_192);
    const res = await handler(
      rawRequest(path, atLimit, { "content-type": "application/json", origin: ORIGIN }),
      d,
    );
    expect(res.status).toBe(200);
    expect(calls()).toBe(1);
  });

  it("refuses the same multibyte body one byte over 8 KiB as 413 and never calls the client", async () => {
    const { deps: d, calls } = countingDeps();
    const overLimit = multibyteBody(8_193);
    expect(new TextEncoder().encode(overLimit).byteLength).toBe(8_193);
    const res = await handler(
      rawRequest(path, overLimit, { "content-type": "application/json", origin: ORIGIN }),
      d,
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(calls()).toBe(0);
  });
});

/** Bodies readJsonBody would refuse (415, 413, 413, 400) if it ran before the gate. */
const BAD_BODIES: ReadonlyArray<{
  label: string;
  body: (good: Record<string, unknown>) => string;
  headers: Record<string, string>;
}> = [
  {
    label: "a text/plain body",
    body: (good) => JSON.stringify(good),
    headers: { "content-type": "text/plain" },
  },
  {
    label: "a declared Content-Length over 8 KiB",
    body: (good) => JSON.stringify(good),
    headers: { "content-type": "application/json", "content-length": "8193" },
  },
  {
    label: "an actual body over 8 KiB",
    body: (good) => JSON.stringify({ ...good, pad: "x".repeat(8_192) }),
    headers: { "content-type": "application/json" },
  },
  {
    label: "malformed JSON",
    body: () => "{",
    headers: { "content-type": "application/json" },
  },
];

/** Gate refusals that must win over any body refusal. */
const GATE_FAILURES: ReadonlyArray<{
  label: string;
  origin: string;
  token: string | null | undefined;
  resolution: TenantResolution | undefined;
  status: number;
  code: string;
}> = [
  {
    label: "no session",
    origin: ORIGIN,
    token: undefined,
    resolution: { ok: false, reason: "no_session" },
    status: 401,
    code: "unauthorized",
  },
  {
    label: "a cross-origin request",
    origin: "https://evil.test",
    token: undefined,
    resolution: undefined,
    status: 403,
    code: "origin_mismatch",
  },
  {
    label: "no access token",
    origin: ORIGIN,
    token: null,
    resolution: undefined,
    status: 401,
    code: "unauthorized",
  },
];

describe.each(ROUTES)("review $name gate order", ({ handler, path, body }) => {
  describe.each(GATE_FAILURES)(
    "with $label",
    ({ origin, token, resolution, status, code }) => {
      it.each(BAD_BODIES)(
        "refuses $label with the gate's status, without reading the body",
        async ({ body: makeBody, headers }) => {
          const { deps: d, calls } = countingDeps(token, resolution);
          const req = rawRequest(path, makeBody(body), { ...headers, origin });
          const res = await handler(req, d);
          expect(res.status).toBe(status);
          expect((await res.json()).error.code).toBe(code);
          expect(req.bodyUsed).toBe(false);
          expect(calls()).toBe(0);
        },
      );
    },
  );
});

/**
 * A request whose body arrives in `chunk`-byte pieces with no length the handler can trust, and
 * whose source records how many bytes were pulled and whether the reader cancelled it (#373 N1).
 */
function streamedRequest(
  path: string,
  text: string,
  headers: Record<string, string>,
  chunk = 1_024,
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
      controller.enqueue(bytes.slice(offset, offset + chunk));
      offset += chunk;
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request(`https://company1.terraoi.test${path}`, {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
  return {
    request,
    pulled: () => Math.min(offset, bytes.byteLength),
    cancelled: () => cancelled,
  };
}

describe.each(ROUTES)("review $name body cap while streaming", ({ handler, path, body }) => {
  const oversized = JSON.stringify(body) + " ".repeat(64 * 1_024);

  it.each([
    ["no Content-Length", {}],
    ["a false, small Content-Length", { "content-length": "16" }],
  ])(
    "refuses a chunked body over 8 KiB with %s as 413 and cancels the stream without reading it all",
    async (_label, length) => {
      const { deps: d, calls } = countingDeps();
      const streamed = streamedRequest(path, oversized, {
        "content-type": "application/json",
        origin: ORIGIN,
        ...length,
      });
      const res = await handler(streamed.request, d);
      expect(res.status).toBe(413);
      expect((await res.json()).error.code).toBe("payload_too_large");
      expect(calls()).toBe(0);
      expect(streamed.cancelled()).toBe(true);
      expect(streamed.pulled()).toBeLessThanOrEqual(8_192 + 2 * 1_024);
    },
  );

  it("accepts a chunked body of exactly 8 KiB with no Content-Length", async () => {
    const { deps: d, calls } = countingDeps();
    const json = JSON.stringify(body);
    const atLimit = json + " ".repeat(8_192 - json.length);
    const streamed = streamedRequest(path, atLimit, {
      "content-type": "application/json",
      origin: ORIGIN,
    });
    const res = await handler(streamed.request, d);
    expect(res.status).toBe(200);
    expect(calls()).toBe(1);
    expect(streamed.cancelled()).toBe(false);
  });
});

/**
 * A request whose body stream sends `failAfter` bytes in 1 KiB pieces and then errors, as when a
 * client aborts mid-upload or the connection resets (#400 N1).
 */
function failingRequest(path: string, failAfter: number): Request {
  const chunk = new TextEncoder().encode(" ".repeat(1_024));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= failAfter) {
        controller.error(new Error("connection reset"));
        return;
      }
      controller.enqueue(chunk);
      sent += chunk.byteLength;
    },
  });
  return new Request(`https://company1.terraoi.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body,
    duplex: "half",
  } as RequestInit);
}

describe.each(ROUTES)("review $name body stream error", ({ handler, path }) => {
  it("answers a body stream that fails mid-read with 400 invalid_request and no RPC", async () => {
    const { deps: d, calls } = countingDeps();
    const res = await handler(failingRequest(path, 2 * 1_024), d);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
    expect(calls()).toBe(0);
  });
});
