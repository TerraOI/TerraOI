import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { CHUNK_ONE, ORG_COMPANY1, ORG_COMPANY2, SOURCE_VERSION_PUBLIC, contextFor } from "./chat-fixtures";
import { openCitedSource, type CitedSourceDeps } from "./cited-source";

/**
 * Loopback harness (COORDINATION.md §6a): one Node `http` listener on 127.0.0.1 stands for both
 * PostgREST and Storage, driven by the real `fetch`. It proves what this library sends and releases.
 * It does not prove Storage's own policy (pgTAP 038) or a hosted project (staging evidence, owed).
 */

const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const USER_TOKEN = "synthetic-user-access-token-shape-only";
const OBJECT_REF = `knowledge/${ORG_COMPANY1}/uploads/38000000-0000-4000-8000-000000000001/object`;
const RPC_PATH = "/rest/v1/rpc/cite_source_object_v1";
const STORAGE_PATH = `/storage/v1/object/authenticated/knowledge/${OBJECT_REF}`;

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  raw: string;
}

let server: Server;
let base = "";
let seen: Seen[] = [];
let rpc: { status: number; body: unknown };
let storage: (res: ServerResponse) => void;
let storageClosed: Promise<void>;
let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += String(chunk)));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, raw });
      if (req.url === RPC_PATH) {
        res.writeHead(rpc.status, { "content-type": "application/json" });
        res.end(JSON.stringify(rpc.body));
        return;
      }
      storageClosed = new Promise((resolve) => res.on("close", () => resolve()));
      storage(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  rpc = {
    status: 200,
    body: [{ o_source_version_id: SOURCE_VERSION_PUBLIC, o_object_ref: OBJECT_REF, o_media_type: "application/pdf" }],
  };
  storage = (res) => res.end("%PDF-synthetic");
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
});

afterEach(() => {
  // Nothing is logged on any path, so the key cannot be either.
  for (const spy of consoleSpies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

function open(deps: Partial<CitedSourceDeps> = {}, organisationId = ORG_COMPANY1) {
  return openCitedSource(contextFor({ organisationId }), USER_TOKEN, CHUNK_ONE, {
    supabaseUrl: base,
    publishableKey: PUBLISHABLE_KEY,
    ...deps,
  });
}

async function openStream(deps: Partial<CitedSourceDeps> = {}) {
  const result = await open(deps);
  if (result.kind !== "stream") throw new Error(`expected a stream, got ${result.kind}`);
  return result;
}

/** Sends one chunk and leaves the response open. */
function sendThenHang(res: ServerResponse) {
  res.writeHead(200);
  res.write("first");
}

describe("opening a cited source over a real socket", () => {
  it("authorizes, then reads Storage, both as the reader and in the context's organisation", async () => {
    const result = await openStream();
    expect(await new Response(result.body).text()).toBe("%PDF-synthetic");

    expect(seen.map((call) => `${call.method} ${call.path}`)).toEqual([`POST ${RPC_PATH}`, `GET ${STORAGE_PATH}`]);
    expect(JSON.parse(seen[0]!.raw)).toEqual({ p_organisation_id: ORG_COMPANY1, p_chunk_id: CHUNK_ONE });
    for (const call of seen) {
      expect(call.headers.authorization).toBe(`Bearer ${USER_TOKEN}`);
      expect(`${JSON.stringify(call.headers)}\n${call.raw}`).not.toMatch(/service[_-]?role|sb_secret_/i);
    }
  });

  it("re-authorizes on every open, for the organisation of that request", async () => {
    await new Response((await openStream()).body).text();
    rpc.body = [];
    expect(await open({}, ORG_COMPANY2)).toEqual({ kind: "not_available" });
    const calls = seen.filter((call) => call.path === RPC_PATH);
    expect(calls.map((call) => (JSON.parse(call.raw) as Record<string, unknown>).p_organisation_id)).toEqual([
      ORG_COMPANY1,
      ORG_COMPANY2,
    ]);
    expect(seen).toHaveLength(3);
  });

  it("takes nothing from Storage's own headers", async () => {
    storage = (res) => {
      res.writeHead(200, { "content-type": "text/html", "content-disposition": `inline; filename="${OBJECT_REF}"`, etag: "x" });
      res.end("bytes");
    };
    const result = await openStream();
    expect(result.headers).toEqual({
      "content-type": "application/pdf",
      "content-disposition": 'inline; filename="source.pdf"',
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    await result.body.cancel();
  });

  it("a scope refusal is a failure, not 'not available', and Storage is not asked", async () => {
    rpc = { status: 401, body: { code: "28000", message: `refused ${OBJECT_REF}` } };
    expect(await open()).toEqual({ kind: "failed", reason: "tenancy" });
    expect(seen).toHaveLength(1);
  });

  it.each([400, 403, 404])("Storage %i after the row was returned is a failure without the key", async (status) => {
    storage = (res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `Object not found: ${OBJECT_REF}` }));
    };
    expect(await open()).toEqual({ kind: "failed", reason: "storage" });
  });

  it("does not follow a redirect with the reader's token", async () => {
    storage = (res) => {
      res.writeHead(302, { location: `${base}/elsewhere` });
      res.end();
    };
    expect(await open()).toEqual({ kind: "failed", reason: "storage" });
    expect(seen).toHaveLength(2);
  });

  it("a Storage that never answers is a timeout, and the connection is released", async () => {
    storage = () => undefined;
    expect(await open({ timeoutMs: 100 })).toEqual({ kind: "failed", reason: "timeout" });
    await storageClosed;
  });

  it("a body that stalls errors the stream with a fixed message and releases the connection", async () => {
    storage = sendThenHang;
    const reader = (await openStream({ timeoutMs: 100 })).body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    await expect(reader.read()).rejects.toThrow(/^cited_source_stream_failed$/);
    await storageClosed;
  });

  it("a connection lost mid-body errors the stream, so a cut file never looks whole", async () => {
    storage = (res) => {
      sendThenHang(res);
      setTimeout(() => res.destroy(), 20);
    };
    const { body } = await openStream();
    await expect(new Response(body).text()).rejects.toThrow(/^cited_source_stream_failed$/);
  });

  it("a slow reader is not timed out: only waits on Storage count", async () => {
    storage = (res) => {
      res.writeHead(200);
      res.write("first");
      setTimeout(() => res.end("last"), 20);
    };
    const { body } = await openStream({ timeoutMs: 150 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await new Response(body).text()).toBe("firstlast");
  });

  it("a client that cancels the body releases the upstream body", async () => {
    storage = sendThenHang;
    const reader = (await openStream()).body.getReader();
    await reader.read();
    await reader.cancel();
    await storageClosed;
  });

  it("a client that aborts the request releases the upstream body", async () => {
    storage = sendThenHang;
    const client = new AbortController();
    const reader = (await openStream({ signal: client.signal })).body.getReader();
    await reader.read();
    client.abort();
    await storageClosed;
    await expect(reader.read()).rejects.toThrow(/^cited_source_stream_failed$/);
  });

  it("a client that has already gone never reaches Storage", async () => {
    expect(await open({ signal: AbortSignal.abort() })).toEqual({ kind: "failed", reason: "aborted" });
    expect(seen.filter((call) => call.path !== RPC_PATH)).toEqual([]);
  });
});
