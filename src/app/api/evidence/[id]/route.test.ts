import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CHUNK_ONE, ORG_COMPANY1, SOURCE_VERSION_PUBLIC, contextFor } from "@/platform/chat/chat-fixtures";
import { EVIDENCE_MESSAGE, handleEvidenceGet, type EvidenceHttpDeps } from "@/platform/chat/evidence-http";
import { SAFE_FAILURE_MESSAGE, type TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";

import { GET } from "./route";

/**
 * T-203, F24: the route that opens a citation. One loopback listener stands for PostgREST and Storage,
 * so this proves what the route asks and what it hands to a browser. Who may read is pgTAP 038 and 187.
 */

const TOKEN = "synthetic-user-access-token-shape-only";
const OBJECT_REF = `knowledge/${ORG_COMPANY1}/uploads/38000000-0000-4000-8000-000000000001/object`;
const URL_OF = (id: string) => `https://company1.terraoi.app/api/evidence/${id}`;

let server: Server;
let base = "";
let seen: { path: string; headers: IncomingMessage["headers"] }[] = [];
let rpc: { status: number; body: unknown };
let storageStatus = 200;
let info: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ path: req.url ?? "", headers: req.headers });
      if (req.url?.startsWith("/rest/")) {
        res.writeHead(rpc.status, { "content-type": "application/json" });
        res.end(JSON.stringify(rpc.body));
        return;
      }
      res.writeHead(storageStatus, { "content-type": "text/html", "x-object": OBJECT_REF });
      res.end(storageStatus === 200 ? "%PDF-synthetic" : `missing ${OBJECT_REF}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const row = (mediaType: string | null) => [
  { o_source_version_id: SOURCE_VERSION_PUBLIC, o_object_ref: OBJECT_REF, o_media_type: mediaType },
];

beforeEach(() => {
  seen = [];
  rpc = { status: 200, body: row("application/pdf") };
  storageStatus = 200;
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  // A log line holds a fixed text and a reason: no chunk, organization, version, key or token.
  const logged = JSON.stringify(info.mock.calls);
  for (const secret of [CHUNK_ONE, ORG_COMPANY1, SOURCE_VERSION_PUBLIC, OBJECT_REF, TOKEN]) expect(logged).not.toContain(secret);
  info.mockRestore();
});

function open(id = CHUNK_ONE, session: Partial<{ reason: TenantFailureReason; accessToken: string | null }> = {}) {
  const deps: EvidenceHttpDeps = {
    session: async () =>
      session.reason === undefined
        ? { ok: true, context: contextFor({ organisationId: ORG_COMPANY1 }), accessToken: session.accessToken === undefined ? TOKEN : session.accessToken }
        : { ok: false, reason: session.reason },
    source: { supabaseUrl: base, publishableKey: "synthetic-publishable-key-not-a-real-key" },
  };
  return handleEvidenceGet(new Request(URL_OF(id)), id, deps);
}

async function expectRefusal(response: Response, status: number, text: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.text()).toBe(text);
}

describe("GET /api/evidence/[id] (T-203, F24)", () => {
  it("asks the database, then streams the file, with no address or object key in the response", async () => {
    const response = await open();
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "application/pdf",
      "content-disposition": 'inline; filename="source.pdf"',
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    expect(await response.text()).toBe("%PDF-synthetic");
    expect(seen.map((call) => call.path)).toEqual([
      "/rest/v1/rpc/cite_source_object_v1",
      `/storage/v1/object/authenticated/knowledge/${OBJECT_REF}`,
    ]);
    for (const call of seen) expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(info).not.toHaveBeenCalled();
  });

  it("asks again on every click: access lost between two clicks closes the file", async () => {
    await (await open()).text();
    rpc.body = [];
    await expectRefusal(await open(), 404, EVIDENCE_MESSAGE.not_available);
    expect(seen.map((call) => call.path.startsWith("/rest/"))).toEqual([true, false, true]);
  });

  it("answers a forged id like a source the reader may not open, and asks nothing for a malformed one", async () => {
    await expectRefusal(await open("../../secrets"), 404, EVIDENCE_MESSAGE.not_available);
    expect(seen).toEqual([]);
    rpc.body = [];
    await expectRefusal(await open("81000000-0000-4000-8000-0000000000ff"), 404, EVIDENCE_MESSAGE.not_available);
    expect(info.mock.calls).toEqual([
      ["citation open refused", { reason: "not_available" }],
      ["citation open refused", { reason: "not_available" }],
    ]);
  });

  it("says that a source has no file, and does not count that as refused", async () => {
    rpc.body = row(null);
    await expectRefusal(await open(), 404, EVIDENCE_MESSAGE.no_file);
    expect(seen).toHaveLength(1);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["no_session", 401],
    ["not_a_member", 403],
    ["membership_not_active", 403],
    ["unknown_host", 403],
    ["backend_failure", 503],
  ] as const)("%s is a %i, before any read", async (reason, status) => {
    await expectRefusal(await open(CHUNK_ONE, { reason }), status, SAFE_FAILURE_MESSAGE[reason]);
    expect(seen).toEqual([]);
    expect(info.mock.calls).toEqual([["citation open refused", { reason }]]);
  });

  it("a session without an access token reads nothing", async () => {
    await expectRefusal(await open(CHUNK_ONE, { accessToken: null }), 401, SAFE_FAILURE_MESSAGE.no_session);
    expect(seen).toEqual([]);
  });

  it("a member the database refuses gets no file, and a failed record or Storage read is an outage", async () => {
    rpc = { status: 401, body: { code: "28000", message: `refused ${OBJECT_REF}` } };
    await expectRefusal(await open(), 403, EVIDENCE_MESSAGE.not_available);
    // What `cite_source_object_v1` answers when the audit row cannot be written (#556).
    rpc = { status: 500, body: { code: "53100", message: `could not extend ${OBJECT_REF}` } };
    await expectRefusal(await open(), 503, SAFE_FAILURE_MESSAGE.backend_failure);
    rpc = { status: 200, body: row("application/pdf") };
    storageStatus = 404;
    await expectRefusal(await open(), 503, SAFE_FAILURE_MESSAGE.backend_failure);
    expect(info.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      { reason: "tenancy" },
      { reason: "backend_failure" },
      { reason: "storage" },
    ]);
  });

  it("the route itself, with no bindings, opens nothing", async () => {
    const response = await GET(new Request(URL_OF(CHUNK_ONE)), { params: Promise.resolve({ id: CHUNK_ONE }) });
    await expectRefusal(response, 401, SAFE_FAILURE_MESSAGE.no_session);
  });
});
