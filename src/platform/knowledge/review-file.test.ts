import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/knowledge/review/file/[id]/route";
import type { TenantContext } from "@/contracts/tenant-context";
import { SAFE_FAILURE_MESSAGE, type TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";

import { REVIEW_FILE_NOT_AVAILABLE, handleReviewFileGet, openReviewFile } from "./review-file";

/**
 * #848, ADR-0028. One loopback listener stands for PostgREST and Storage, so this proves what the route
 * asks and what it hands to a browser. Who may open a file is pgTAP 189.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const VERSION = "71000000-0000-4000-8000-000000000001";
const TOKEN = "synthetic-user-access-token-shape-only";
const OBJECT_REF = `knowledge/${ORG}/uploads/38000000-0000-4000-8000-000000000001/object`;
const URL_OF = (id: string) => `https://company1.terraoi.app/api/knowledge/review/file/${id}`;

let server: Server;
let base = "";
let seen: { path: string; headers: IncomingMessage["headers"]; body: string }[] = [];
let rpc: { status: number; body: unknown };
let storageStatus = 200;
let info: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => (body += part));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", headers: req.headers, body });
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

const row = (mediaType: string | null, objectRef = OBJECT_REF) => [{ o_object_ref: objectRef, o_media_type: mediaType }];

beforeEach(() => {
  seen = [];
  rpc = { status: 200, body: row("application/pdf") };
  storageStatus = 200;
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  // A log line holds a fixed text and a reason: no organization, version, key or token.
  const logged = JSON.stringify(info.mock.calls);
  for (const secret of [ORG, VERSION, OBJECT_REF, TOKEN]) expect(logged).not.toContain(secret);
  info.mockRestore();
});

function open(id = VERSION, session: { reason?: TenantFailureReason; accessToken?: string | null } = {}) {
  const { reason, accessToken = TOKEN } = session;
  const config = { postgrestBaseUrl: `${base}/rest/v1`, publishableKey: "synthetic-publishable-key-not-a-real-key" };
  return handleReviewFileGet(new Request(URL_OF(id)), id, {
    resolveContext: async () =>
      reason === undefined ? { ok: true, context: { organisationId: ORG } as TenantContext } : { ok: false, reason },
    accessToken: async () => accessToken,
    open: (caller, sourceVersionId, signal) => openReviewFile(caller, sourceVersionId, config, { signal }),
  });
}

async function expectRefusal(response: Response, status: number, text: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.text()).toBe(text);
}
const reasons = () => info.mock.calls.map((call: unknown[]) => call[1]);

describe("GET /api/knowledge/review/file/[id] (#848)", () => {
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
      "/rest/v1/rpc/open_review_file_v1",
      `/storage/v1/object/authenticated/knowledge/${OBJECT_REF}`,
    ]);
    expect(JSON.parse(seen[0]!.body)).toEqual({ p_organisation_id: ORG, p_source_version_id: VERSION });
    for (const call of seen) expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(info).not.toHaveBeenCalled();
  });

  it("downloads a type that a browser must not render", async () => {
    rpc.body = row("text/html");
    const response = await open();
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    await response.text();
  });

  it("asks again on every click: after a decision the file closes", async () => {
    await (await open()).text();
    rpc.body = [];
    await expectRefusal(await open(), 404, REVIEW_FILE_NOT_AVAILABLE);
    expect(seen.map((call) => call.path.startsWith("/rest/"))).toEqual([true, false, true]);
  });

  it("gives everybody who may not open it the same answer", async () => {
    await expectRefusal(await open("../../secrets"), 404, REVIEW_FILE_NOT_AVAILABLE);
    for (const reason of ["not_a_member", "membership_not_active", "tenant_not_live", "unknown_host"] as const) {
      await expectRefusal(await open(VERSION, { reason }), 404, REVIEW_FILE_NOT_AVAILABLE);
    }
    expect(seen).toEqual([]);
    rpc.body = [];
    await expectRefusal(await open(), 404, REVIEW_FILE_NOT_AVAILABLE);
    rpc.body = row(null);
    await expectRefusal(await open(), 404, REVIEW_FILE_NOT_AVAILABLE);
    rpc = { status: 401, body: { code: "28000", message: `refused ${OBJECT_REF}` } };
    await expectRefusal(await open(), 404, REVIEW_FILE_NOT_AVAILABLE);
    expect(seen.every((call) => call.path.startsWith("/rest/"))).toBe(true);
  });

  it("asks a person with no session to sign in, before any read", async () => {
    await expectRefusal(await open(VERSION, { reason: "no_session" }), 401, SAFE_FAILURE_MESSAGE.no_session);
    await expectRefusal(await open(VERSION, { accessToken: null }), 401, SAFE_FAILURE_MESSAGE.no_session);
    expect(seen).toEqual([]);
  });

  it("calls a failed session read, record, row or Storage read an outage", async () => {
    const outage = SAFE_FAILURE_MESSAGE.backend_failure;
    await expectRefusal(await open(VERSION, { reason: "backend_failure" }), 503, outage);
    // What `open_review_file_v1` answers when the record cannot be written.
    rpc = { status: 500, body: { code: "53100", message: `could not extend ${OBJECT_REF}` } };
    await expectRefusal(await open(), 503, outage);
    rpc = { status: 200, body: row("application/pdf", "../other-bucket/object") };
    await expectRefusal(await open(), 503, outage);
    rpc.body = row("application/pdf");
    storageStatus = 404;
    await expectRefusal(await open(), 503, outage);
    expect(reasons()).toEqual(["backend_failure", "backend_failure", "invalid_response", "storage"].map((reason) => ({ reason })));
  });

  it("the route itself, with no bindings, opens nothing", async () => {
    const response = await GET(new Request(URL_OF(VERSION)), { params: Promise.resolve({ id: VERSION }) });
    await expectRefusal(response, 503, SAFE_FAILURE_MESSAGE.backend_failure);
    expect(reasons()).toEqual([{ reason: "not_configured" }]);
  });
});
