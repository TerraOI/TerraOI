import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { TenantResolution } from "@/platform/tenancy/resolve-tenant-context";

import {
  handleCreateSubmission,
  handleReviewSubmission,
  type SubmissionDeps,
} from "./submission-handlers";
import { SAFE_SUBMISSION_RPC_MESSAGE, createSubmissionRpcClient, type SubmissionRpcClient } from "./submission-rpc";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a1";
const COLLECTION = "51000000-0000-4000-8000-000000000001";
const SUBMISSION = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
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
  client?: Partial<SubmissionRpcClient>;
}): SubmissionDeps {
  const resolution: TenantResolution = overrides?.resolution ?? { ok: true, context: context() };
  const client: SubmissionRpcClient = {
    submit: async () => ({ ok: true, id: SUBMISSION }),
    audiences: async () => ({ ok: true, audiences: [] }),
    review: async () => ({ ok: true, id: SUBMISSION }),
    withdraw: async () => ({ ok: true, id: SUBMISSION }),
    ...overrides?.client,
  };
  return {
    resolveContext: async () => resolution,
    accessToken: async () => (overrides?.token === undefined ? TOKEN : overrides.token),
    client,
  };
}

describe("submission handlers", () => {
  it("create returns 201 and never takes org from the body", async () => {
    let seenOrg: string | undefined;
    const d = deps({
      client: {
        submit: async (input) => {
          seenOrg = input.context.organisationId;
          return { ok: true, id: SUBMISSION };
        },
      },
    });
    const res = await handleCreateSubmission(
      request("/api/knowledge/submissions", {
        collectionId: COLLECTION,
        kind: "note",
        proposedText: "Synthetic create body.",
        contextDataClass: "public",
        organisationId: "22222222-2222-4222-8222-222222222222",
      }),
      d,
    );
    // strictObject rejects organisationId → invalid_request
    expect(res.status).toBe(400);
    expect(seenOrg).toBeUndefined();

    const ok = await handleCreateSubmission(
      request("/api/knowledge/submissions", {
        collectionId: COLLECTION,
        kind: "note",
        proposedText: "Synthetic create body.",
        contextDataClass: "public",
      }),
      d,
    );
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ submissionId: SUBMISSION });
    expect(seenOrg).toBe(ORG);
  });

  it("forwards the retry id of a save to the submit (#835)", async () => {
    const seen: Array<string | null | undefined> = [];
    const d = deps({
      client: {
        submit: async (input) => {
          seen.push(input.retryId);
          return { ok: true, id: SUBMISSION };
        },
      },
    });
    const retryId = "a8350000-0000-4000-8000-000000000001";
    const body = {
      collectionId: COLLECTION,
      kind: "note",
      proposedText: "Synthetic retry body.",
      contextDataClass: "public",
      retryId,
    };
    const first = await handleCreateSubmission(request("/api/knowledge/submissions", body), d);
    const again = await handleCreateSubmission(request("/api/knowledge/submissions", body), d);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ submissionId: SUBMISSION });
    expect(await again.json()).toEqual({ submissionId: SUBMISSION });
    expect(seen).toEqual([retryId, retryId]);
  });

  it("refuses origin mismatch and missing session; review maps tenancy", async () => {
    const badOrigin = await handleCreateSubmission(
      request(
        "/api/knowledge/submissions",
        {
          collectionId: COLLECTION,
          kind: "note",
          proposedText: "x",
          contextDataClass: "public",
        },
        "https://evil.test",
      ),
      deps(),
    );
    expect(badOrigin.status).toBe(403);

    const noSession = await handleReviewSubmission(
      request(`/api/knowledge/submissions/${SUBMISSION}/review`, { decision: "approve" }),
      deps({ resolution: { ok: false, reason: "no_session" } }),
      SUBMISSION,
    );
    expect(noSession.status).toBe(401);

    const tenancy = await handleReviewSubmission(
      request(`/api/knowledge/submissions/${SUBMISSION}/review`, { decision: "approve" }),
      deps({
        client: {
          review: async () => ({
            ok: false,
            kind: "tenancy",
            message: "You do not have permission to perform this action in this workspace.",
          }),
        },
      }),
      SUBMISSION,
    );
    expect(tenancy.status).toBe(403);
    expect((await tenancy.json()).error.code).toBe("tenancy");
  });

  it("create maps an FAQ-0018 audience refusal to 409 audience_refused with the safe message", async () => {
    const res = await handleCreateSubmission(
      request("/api/knowledge/submissions", {
        collectionId: COLLECTION,
        kind: "note",
        proposedText: "Synthetic create body.",
        contextDataClass: "public",
      }),
      deps({
        client: {
          submit: async () => ({
            ok: false,
            kind: "audience_refused",
            reason: "audience_wider_than_sources",
            message: SAFE_SUBMISSION_RPC_MESSAGE.audience_refused,
          }),
        },
      }),
    );
    expect(res.status).toBe(409);
    // Status, code and message only: whether `reason` appears in the body is open (D-53).
    const json = await res.json();
    expect(json.error.code).toBe("audience_refused");
    expect(json.error.message).toBe(SAFE_SUBMISSION_RPC_MESSAGE.audience_refused);
  });

  // The whole path below the route, with only PostgREST's answer scripted (#886).
  const createAgainst = (error: Record<string, unknown>) =>
    handleCreateSubmission(
      request("/api/knowledge/submissions", {
        collectionId: COLLECTION,
        kind: "note",
        proposedText: "Synthetic create body.",
        contextDataClass: "public",
        retryId: "a8860000-0000-4000-8000-000000000001",
      }),
      deps({
        client: createSubmissionRpcClient({
          postgrestBaseUrl: "https://postgrest.test",
          publishableKey: "synthetic-publishable-key-not-a-real-key",
          fetchImpl: async () => Response.json(error, { status: 400 }),
        }),
      }),
    );

  it("create answers a reused retry id with 409 retry_id_reused and no database text (#886)", async () => {
    const res = await createAgainst({
      code: "22023",
      message: "this retry id was already used for a different save",
      details: "retry_id_reused",
      hint: "pg: secret-detail",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: "retry_id_reused", message: SAFE_SUBMISSION_RPC_MESSAGE.retry_id_reused },
    });
    expect(SAFE_SUBMISSION_RPC_MESSAGE.retry_id_reused).not.toMatch(/audience|retry id|22023/i);
  });

  const reviewAgainst = (error: Record<string, unknown>) =>
    handleReviewSubmission(
      request(`/api/knowledge/submissions/${SUBMISSION}/review`, { decision: "approve" }),
      deps({
        client: createSubmissionRpcClient({
          postgrestBaseUrl: "https://postgrest.test",
          publishableKey: "synthetic-publishable-key-not-a-real-key",
          fetchImpl: async () => Response.json(error, { status: 400 }),
        }),
      }),
      SUBMISSION,
    );

  it("review answers a live duplicate with 409 identical_note and the fixed text (#683)", async () => {
    const res = await reviewAgainst({
      code: "22023",
      message: "pg: secret-detail",
      details: "identical_note",
      hint: null,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: "identical_note", message: "An identical note is already in this collection." },
    });
  });

  it("review keeps every other refusal out of identical_note, whatever its message says (#683)", async () => {
    for (const error of [
      { code: "22023", message: "the submission could not be approved", details: null },
      { code: "22023", message: "an identical note is already in this collection", details: null },
      { code: "22023", message: "synthetic", details: "retry_id_reused" },
      { code: "23505", message: "duplicate key value violates unique constraint", details: "Key (x)=(y) already exists." },
      { code: "23514", message: "synthetic", details: "identical_note" },
    ]) {
      const res = await reviewAgainst(error);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: { code: "rejected", message: SAFE_SUBMISSION_RPC_MESSAGE.rejected },
      });
    }
  });

  it("create keeps every other refusal out of retry_id_reused (#886)", async () => {
    for (const error of [
      { code: "22023", message: "the named run is not an answered run of this caller (FAQ-0025)", details: null },
      { code: "23514", message: "collection does not clear the submission data class", details: null },
      { code: "23514", message: "synthetic", details: "retry_id_reused" },
    ]) {
      const res = await createAgainst(error);
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe("rejected");
    }
  });
});

/** The submission body cap in bytes (`MAX_REQUEST_BODY_BYTES` in submission-handlers.ts). */
const SUBMISSION_BODY_CAP = 220_000;

/**
 * A body that arrives in 16 KiB pieces with no Content-Length, recording how much was pulled and
 * whether the reader cancelled it; `failAfter` makes the stream error after that many bytes.
 */
function streamedRequest(
  path: string,
  text: string,
  failAfter?: number,
): { request: Request; pulled: () => number; cancelled: () => boolean } {
  const bytes = new TextEncoder().encode(text);
  const chunk = 16 * 1_024;
  let offset = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (failAfter !== undefined && offset >= failAfter) {
        controller.error(new Error("connection reset"));
        return;
      }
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
    headers: { "content-type": "application/json", origin: ORIGIN },
    body,
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => Math.min(offset, bytes.byteLength), cancelled: () => cancelled };
}

describe("submission request bodies are capped while streaming (audit)", () => {
  const oversized = JSON.stringify({ decision: "approve" }) + " ".repeat(1_024 * 1_024);

  function countingDeps(): { d: SubmissionDeps; calls: () => number } {
    let calls = 0;
    const count = async () => {
      calls += 1;
      return { ok: true as const, id: SUBMISSION };
    };
    return { d: deps({ client: { submit: count, review: count } }), calls: () => calls };
  }

  it("refuses a create body over the cap with no Content-Length as 413 and stops reading it", async () => {
    const { d, calls } = countingDeps();
    const streamed = streamedRequest("/api/knowledge/submissions", oversized);
    const res = await handleCreateSubmission(streamed.request, d);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(streamed.cancelled()).toBe(true);
    expect(streamed.pulled()).toBeLessThanOrEqual(SUBMISSION_BODY_CAP + 2 * 16 * 1_024);
    expect(calls()).toBe(0);
  });

  it("refuses a review body over the cap with no Content-Length as 413 and stops reading it", async () => {
    const { d, calls } = countingDeps();
    const streamed = streamedRequest(`/api/knowledge/submissions/${SUBMISSION}/review`, oversized);
    const res = await handleReviewSubmission(streamed.request, d, SUBMISSION);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(streamed.cancelled()).toBe(true);
    expect(calls()).toBe(0);
  });

  it("answers a body stream that fails mid-read with 400 invalid_request and no RPC", async () => {
    const { d, calls } = countingDeps();
    const streamed = streamedRequest("/api/knowledge/submissions", " ".repeat(64 * 1_024), 32 * 1_024);
    const res = await handleCreateSubmission(streamed.request, d);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
    expect(calls()).toBe(0);
  });
});
