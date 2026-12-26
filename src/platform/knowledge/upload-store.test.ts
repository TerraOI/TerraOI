import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { createPostgresUploadStore } from "./upload-store";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const USER_1 = "00000000-0000-4000-8000-0000000000a1";
const COLLECTION = "22222222-2222-4222-8222-222222222222";
const UPLOAD = "33333333-3333-4333-8333-333333333333";
const SOURCE = "44444444-4444-4444-8444-444444444444";
const VERSION = "66666666-6666-4666-8666-666666666666";

function fakeJwt(sub: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT","role":"authenticated"}')}.${b64(
    `{"sub":"${sub}","exp":1800003600}`,
  )}.${b64(`synthetic-signature-${sub}`)}`;
}

const CTX: TenantContext = createTenantContext({
  organisationId: ORG_A,
  host: "company1.terraoi.test",
  userId: USER_1,
  membershipId: "55555555-5555-4555-8555-555555555555",
  membershipStatus: "active",
  roles: ["member"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-11-11T00:00:00.000Z",
});
const BASE = "http://127.0.0.1:1";
// Synthetic publishable key (#366 ruling, FAQ-0027): not a real key and not JWT-shaped.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

/** A PostgREST error body for a raised SQLSTATE; the message is what must never travel further. */
function raised(status: number, code: string): Response {
  return jsonResponse(status, { code, message: "synthetic database text", details: null, hint: null });
}

function storeAnswering(answer: () => Response) {
  const sent: string[] = [];
  const fetchImpl: FetchImpl = async (input) => {
    sent.push(input);
    return answer();
  };
  const store = createPostgresUploadStore({
    context: CTX,
    accessToken: fakeJwt(USER_1),
    rpc: { postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl },
  });
  return { store, sent };
}

const BEGIN = {
  organisationId: ORG_A,
  collectionId: COLLECTION,
  idempotencyKey: "idem-key-0001",
  filename: "synthetic.pdf",
  maxBytes: 1024,
  sessionTtlSeconds: 1800,
  maxOpenSessionsPerUser: 10,
};

const REGISTER = {
  uploadId: UPLOAD,
  organisationId: ORG_A,
  userId: USER_1,
  contentHash: "a".repeat(64),
  sizeBytes: 10,
  mediaType: "application/pdf",
};

// The refusals `20261116213000_capture_scope.sql` raises with their own SQLSTATE reach the store as
// `backend_failure` + `sqlstate`. Answering all of them "unavailable" made the handler say 503 for a
// quota or a missing index, and left its `quota_exceeded` / `index_generation_missing` arms dead.
describe("createPostgresUploadStore.beginSession — SQLSTATE refusals", () => {
  it("returns the session row on success", async () => {
    const { store, sent } = storeAnswering(() =>
      jsonResponse(200, [
        {
          o_session_id: UPLOAD,
          o_object_ref: `knowledge/${ORG_A}/uploads/${UPLOAD}/object`,
          o_max_size_bytes: 1024,
          o_expires_at: "2026-12-11T12:30:00+00:00",
          o_state: "awaiting_upload",
          o_reused: false,
        },
      ]),
    );
    await expect(store.beginSession(BEGIN)).resolves.toMatchObject({
      status: "ok",
      session: { id: UPLOAD, organisationId: ORG_A, createdBy: USER_1, maxBytes: 1024 },
    });
    expect(sent).toEqual([`${BASE}/rpc/begin_upload_session_v1`]);
  });

  it("maps 53100 (too many open upload sessions) to quota_exceeded", async () => {
    const { store } = storeAnswering(() => raised(500, "53100"));
    await expect(store.beginSession(BEGIN)).resolves.toEqual({ status: "quota_exceeded" });
  });

  it("keeps the tenancy mapping: 28000 is no_tenant_scope, 42501 is not_publishable", async () => {
    await expect(storeAnswering(() => raised(403, "28000")).store.beginSession(BEGIN)).resolves.toEqual({
      status: "no_tenant_scope",
    });
    await expect(storeAnswering(() => raised(403, "42501")).store.beginSession(BEGIN)).resolves.toEqual({
      status: "not_publishable",
    });
  });

  // 22023 here is a malformed idempotency key or filename, 55000 is not raised by this RPC at all:
  // neither is a quota, so neither is reported as one.
  it.each(["22023", "55000", "23514", "XX000"])("stays unavailable for %s", async (code) => {
    const { store } = storeAnswering(() => raised(400, code));
    await expect(store.beginSession(BEGIN)).rejects.toThrow("begin_upload_session_v1 unavailable");
  });

  it("stays unavailable when the backend failed without a SQLSTATE", async () => {
    const { store } = storeAnswering(() => new Response("bad gateway", { status: 502 }));
    await expect(store.beginSession(BEGIN)).rejects.toThrow("begin_upload_session_v1 unavailable");
  });

  it("never carries the database's text in what it throws", async () => {
    const { store } = storeAnswering(() => raised(400, "22023"));
    await expect(store.beginSession(BEGIN)).rejects.not.toThrow(/synthetic database text/);
  });
});

// The RPC finds an earlier session by organisation, user and idempotency key only, so `o_reused` says
// nothing about the destination: the store has to read which collection that session was issued for.
describe("createPostgresUploadStore.beginSession — a reused session", () => {
  const OTHER_COLLECTION = "77777777-7777-4777-8777-77777777abcd";
  const OBJECT_REF = `knowledge/${ORG_A}/uploads/${UPLOAD}/object`;
  const BEGIN_REUSED = {
    o_session_id: UPLOAD,
    o_object_ref: OBJECT_REF,
    o_max_size_bytes: 1024,
    o_expires_at: "2026-12-11T12:30:00+00:00",
    o_state: "awaiting_upload",
    o_reused: true,
  };
  const found = (collectionId: string) => ({
    o_session_id: UPLOAD,
    o_organisation_id: ORG_A,
    o_collection_id: collectionId,
    o_created_by: USER_1,
    o_idempotency_key: BEGIN.idempotencyKey,
    o_object_ref: OBJECT_REF,
    o_max_size_bytes: 1024,
    o_state: "awaiting_upload",
    o_reason_code: null,
    o_expires_at: "2026-12-11T12:30:00+00:00",
    o_created_at: "2026-12-11T12:00:00+00:00",
    o_source_id: null,
    o_source_version_id: null,
  });

  /** First answer is the begin row, second is whatever the session read returns. */
  function reusedStore(read: () => Response) {
    const answers = [() => jsonResponse(200, [BEGIN_REUSED]), read];
    return storeAnswering(() => (answers.shift() as () => Response)());
  }

  it("returns the stored session when the destination is the same", async () => {
    const { store, sent } = reusedStore(() => jsonResponse(200, [found(COLLECTION)]));
    await expect(store.beginSession(BEGIN)).resolves.toMatchObject({
      status: "ok",
      session: { id: UPLOAD, collectionId: COLLECTION, createdAt: "2026-12-11T12:00:00+00:00" },
    });
    expect(sent).toEqual([`${BASE}/rpc/begin_upload_session_v1`, `${BASE}/rpc/find_upload_session_v1`]);
  });

  it("refuses a changed destination and does not name the first one", async () => {
    const { store } = reusedStore(() => jsonResponse(200, [found(OTHER_COLLECTION)]));
    await expect(store.beginSession(BEGIN)).resolves.toEqual({ status: "idempotency_key_reused" });
  });

  it("compares ids, not letter case", async () => {
    const { store } = reusedStore(() => jsonResponse(200, [found(OTHER_COLLECTION)]));
    await expect(
      store.beginSession({ ...BEGIN, collectionId: OTHER_COLLECTION.toUpperCase() }),
    ).resolves.toMatchObject({ status: "ok", session: { collectionId: OTHER_COLLECTION } });
  });

  it.each([
    ["finds nothing", () => jsonResponse(200, [])],
    ["is refused", () => raised(403, "28000")],
    ["fails", () => new Response("bad gateway", { status: 502 })],
    ["has another shape", () => jsonResponse(200, [{ o_session_id: UPLOAD }])],
  ])("throws rather than succeeds when the session read %s", async (_label, read) => {
    const { store, sent } = reusedStore(read);
    await expect(store.beginSession(BEGIN)).rejects.toThrow("find_upload_session_v1");
    expect(sent).toHaveLength(2);
  });
});

describe("createPostgresUploadStore.registerVersion — SQLSTATE refusals", () => {
  it("returns the registered version on success", async () => {
    const { store, sent } = storeAnswering(() =>
      jsonResponse(200, [
        { o_source_id: SOURCE, o_source_version_id: VERSION, o_state: "received", o_already_uploaded: false },
      ]),
    );
    await expect(store.registerVersion(REGISTER)).resolves.toEqual({
      status: "ok",
      sourceId: SOURCE,
      sourceVersionId: VERSION,
      state: "received",
      alreadyUploaded: false,
    });
    expect(sent).toEqual([`${BASE}/rpc/register_source_version_v1`]);
  });

  it.each(["awaiting_review", "published", "revoked"])("reports the state the database answers: %s (#643)", async (state) => {
    const { store } = storeAnswering(() =>
      jsonResponse(200, [
        { o_source_id: SOURCE, o_source_version_id: VERSION, o_state: state, o_already_uploaded: true },
      ]),
    );
    await expect(store.registerVersion(REGISTER)).resolves.toMatchObject({ status: "ok", state, alreadyUploaded: true });
  });

  it("maps 55000 (no active embedding index) to index_generation_missing", async () => {
    const { store } = storeAnswering(() => raised(400, "55000"));
    await expect(store.registerVersion(REGISTER)).resolves.toEqual({
      status: "refused",
      reason: "index_generation_missing",
    });
  });

  it("keeps the tenancy mapping: 42501 is not_publishable", async () => {
    const { store } = storeAnswering(() => raised(403, "42501"));
    await expect(store.registerVersion(REGISTER)).resolves.toEqual({ status: "refused", reason: "not_publishable" });
  });

  // 22023 is raised at three sites in this RPC (content hash, media type, measured size) and the
  // SQLSTATE alone does not say which, so it is not reported as `size_exceeded` or `invalid_hash`.
  // 53100 is not raised by this RPC.
  it.each(["22023", "53100", "23514", "XX000"])("stays unavailable for %s", async (code) => {
    const { store } = storeAnswering(() => raised(400, code));
    await expect(store.registerVersion(REGISTER)).rejects.toThrow("register_source_version_v1 unavailable");
  });

  it("stays unavailable when the backend failed without a SQLSTATE", async () => {
    const { store } = storeAnswering(() => new Response("bad gateway", { status: 502 }));
    await expect(store.registerVersion(REGISTER)).rejects.toThrow("register_source_version_v1 unavailable");
  });
});

describe("createPostgresUploadStore.findStatus", () => {
  const ASK = { uploadId: UPLOAD, organisationId: ORG_A };
  const row = (o_version_state: string, o_waiting_for_box: unknown) =>
    jsonResponse(200, [{ o_version_state, o_waiting_for_box }]);

  it("returns the state and whether the job waits for the box", async () => {
    const { store, sent } = storeAnswering(() => row("extracting", true));
    await expect(store.findStatus(ASK)).resolves.toEqual({ versionState: "extracting", waitingForBox: true });
    expect(sent).toEqual([`${BASE}/rpc/knowledge_upload_status_v1`]);
  });

  it("no row and a refused scope are the same null", async () => {
    await expect(storeAnswering(() => jsonResponse(200, [])).store.findStatus(ASK)).resolves.toBeNull();
    await expect(storeAnswering(() => raised(403, "28000")).store.findStatus(ASK)).resolves.toBeNull();
  });

  // A withdrawn version is never a row (the RPC withholds it), so its state here is a wrong answer.
  it.each([
    ["an unknown state", () => row("somewhere", false)],
    ["a withdrawn state", () => row("revoked", false)],
    ["a missing flag", () => row("extracting", null)],
    ["an extra column", () => jsonResponse(200, [{ o_version_state: "failed", o_waiting_for_box: false, o_note: "x" }])],
  ])("throws on %s", async (_label, answer) => {
    await expect(storeAnswering(answer).store.findStatus(ASK)).rejects.toThrow("knowledge_upload_status_v1 shape mismatch");
  });

  it("throws, with no database text, when the backend failed", async () => {
    const { store } = storeAnswering(() => raised(500, "XX000"));
    await expect(store.findStatus(ASK)).rejects.toThrow(/^knowledge_upload_status_v1 unavailable$/);
  });
});
