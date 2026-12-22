import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_UPLOAD_BYTES } from "./object-validator";
import { createSignedUploadUrl, createSupabaseObjectStore } from "./object-store-supabase";
import { DEFAULT_UPLOAD_LIMITS, handleCompleteUpload, type UploadDeps, type UploadSession } from "./upload-session";

/**
 * Storage over a real socket (COORDINATION.md §6a): a Storage that stalls must not hold the request
 * open, and one that sends too much must not be buffered. The adapter uses its real `fetch`.
 */

const TOKEN = "synthetic-access-token";
const OBJECT_REF = "knowledge/org/uploads/secret-id/object";
const TIMEOUT_MS = 150;
const CHUNK = Buffer.alloc(1024 * 1024, 0x61);

let server: Server;
let base = "";
const sockets = new Set<Socket>();
let respond: (response: ServerResponse, request: IncomingMessage) => void = () => undefined;

const stallBeforeHeaders = () => undefined;
const stallMidBody = (response: ServerResponse) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.write('{"url":');
};

beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume();
    respond(response, request);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  respond = stallBeforeHeaders;
});

const store = (timeoutMs?: number) =>
  createSupabaseObjectStore({ supabaseUrl: base, accessToken: TOKEN, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

async function failureOf(call: Promise<unknown>): Promise<Error> {
  const error = await call.then(
    () => null,
    (thrown: unknown) => thrown as Error,
  );
  if (error === null) throw new Error("expected the call to fail");
  return error;
}

describe("a Storage that stalls (T-112)", () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    ["read", () => store(TIMEOUT_MS).readBounded(OBJECT_REF, 1024)],
    ["remove", () => store(TIMEOUT_MS).remove(OBJECT_REF)],
    [
      "sign",
      () => createSignedUploadUrl({ supabaseUrl: base, accessToken: TOKEN, objectRef: OBJECT_REF, timeoutMs: TIMEOUT_MS }),
    ],
  ];

  it.each(calls)("%s ends in a timeout that names neither the key nor the token", async (_name, call) => {
    const error = await failureOf(call());
    expect(error.name).toBe("TimeoutError");
    expect(error.message).not.toContain("secret-id");
    expect(error.message).not.toContain(TOKEN);
  });

  it.each(calls.filter(([name]) => name !== "remove"))("%s is still bounded once the body has started", async (_name, call) => {
    respond = stallMidBody;
    expect((await failureOf(call())).name).toBe("TimeoutError");
  });

  it("leaves the upload open and answers 503, so completing it can be retried", async () => {
    const session: UploadSession = {
      id: "7b0f4a52-6f0e-4d0c-9d2e-3a1b5c7d9e10",
      organisationId: "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01",
      collectionId: "b1d1e0a6-1a5c-4d7e-9c47-2c1e6a5b0f22",
      createdBy: "6f0a1e6a-8f4a-4b57-9e30-1d6b9a0e4a11",
      idempotencyKey: "synthetic-key-1",
      objectRef: OBJECT_REF,
      maxBytes: MAX_UPLOAD_BYTES,
      state: "awaiting_upload",
      reasonCode: null,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      createdAt: new Date().toISOString(),
      sourceId: null,
      sourceVersionId: null,
    };
    const registerVersion = vi.fn();
    const recordOutcome = vi.fn();
    const deps = {
      resolveContext: async () => ({
        ok: true,
        context: { organisationId: session.organisationId, userId: session.createdBy },
      }),
      store: { beginSession: vi.fn(), findSession: async () => session, registerVersion, recordOutcome },
      objects: store(TIMEOUT_MS),
    } as unknown as UploadDeps;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const origin = "https://company1.terraoi.app";
      const response = await handleCompleteUpload(
        new Request(`${origin}/api/knowledge/uploads/${session.id}/complete`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ sha256: "a".repeat(64) }),
        }),
        deps,
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "storage_unavailable" } });
      expect(recordOutcome).not.toHaveBeenCalled();
      expect(registerVersion).not.toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(/secret-id|synthetic-access-token/);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("a Storage that sends too many bytes (T-112)", () => {
  it("the bound the capture path reads with is the upload size limit", () => {
    expect(DEFAULT_UPLOAD_LIMITS.maxBytes).toBe(MAX_UPLOAD_BYTES);
  });

  it("stops reading an undeclared, endless body just past the upload size limit", async () => {
    let closed: Promise<void> = Promise.resolve();
    respond = (response) => {
      closed = new Promise((resolve) => response.on("close", () => resolve()));
      // No content-length, and it never ends by itself: only the reader can stop it.
      response.writeHead(200, { "content-type": "application/octet-stream" });
      const pump = () => {
        while (!response.destroyed && response.write(CHUNK));
        if (!response.destroyed) response.once("drain", pump);
      };
      pump();
    };
    const result = await store(20_000).readBounded(OBJECT_REF, MAX_UPLOAD_BYTES);
    if (result.status !== "oversize") throw new Error(`expected oversize, got ${result.status}`);
    expect(result.sizeBytes).toBeGreaterThan(MAX_UPLOAD_BYTES);
    expect(result.sizeBytes).toBeLessThanOrEqual(MAX_UPLOAD_BYTES + CHUNK.byteLength);
    // The connection is dropped, not left draining.
    await closed;
  }, 30_000);

  it("accepts an object of exactly the limit, whole and in order", async () => {
    const bytes = Buffer.alloc(MAX_UPLOAD_BYTES);
    for (let at = 0; at < bytes.length; at += 4096) bytes.writeUInt32LE(at, at);
    respond = (response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(bytes);
    };
    const result = await store().readBounded(OBJECT_REF, MAX_UPLOAD_BYTES);
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    expect(Buffer.compare(Buffer.from(result.bytes), bytes)).toBe(0);
  }, 30_000);
});

// The read asks for a range from byte 0. An object with no bytes has no byte 0, so a server that
// honours Range answers 416, and that answer has to reach capture as an empty object.
describe("a Storage that holds a zero-byte object (T-112)", () => {
  const unsatisfiable = (response: ServerResponse) => {
    response.writeHead(416, { "content-range": "bytes */0" });
    response.end();
  };

  it("reads it as ok and empty", async () => {
    const ranges: Array<string | undefined> = [];
    respond = (response, request) => {
      ranges.push(request.headers.range);
      unsatisfiable(response);
    };
    await expect(store().readBounded(OBJECT_REF, 1024)).resolves.toEqual({ status: "ok", bytes: new Uint8Array(0) });
    expect(ranges).toEqual(["bytes=0-1024"]);
  });

  it("refuses the upload as empty_object and removes the object, instead of answering 503 to every retry", async () => {
    const methods: Array<string | undefined> = [];
    respond = (response, request) => {
      methods.push(request.method);
      if (request.method === "GET") return unsatisfiable(response);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    };
    const session: UploadSession = {
      id: "7b0f4a52-6f0e-4d0c-9d2e-3a1b5c7d9e11",
      organisationId: "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01",
      collectionId: "b1d1e0a6-1a5c-4d7e-9c47-2c1e6a5b0f22",
      createdBy: "6f0a1e6a-8f4a-4b57-9e30-1d6b9a0e4a11",
      idempotencyKey: "synthetic-key-2",
      objectRef: OBJECT_REF,
      maxBytes: MAX_UPLOAD_BYTES,
      state: "awaiting_upload",
      reasonCode: null,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      createdAt: new Date().toISOString(),
      sourceId: null,
      sourceVersionId: null,
    };
    const registerVersion = vi.fn();
    const recordOutcome = vi.fn(async () => undefined);
    const deps = {
      resolveContext: async () => ({
        ok: true,
        context: { organisationId: session.organisationId, userId: session.createdBy },
      }),
      store: { beginSession: vi.fn(), findSession: async () => session, registerVersion, recordOutcome },
      objects: store(),
    } as unknown as UploadDeps;
    const origin = "https://company1.terraoi.app";

    const response = await handleCompleteUpload(
      new Request(`${origin}/api/knowledge/uploads/${session.id}/complete`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ sha256: "a".repeat(64) }),
      }),
      deps,
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "empty_object" } });
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    expect(recordOutcome).toHaveBeenCalledWith(expect.objectContaining({ state: "failed", reason: "empty_object" }));
    expect(registerVersion).not.toHaveBeenCalled();
    // The bytes were read, then the refused object was deleted while the session was still open.
    expect(methods).toEqual(["GET", "DELETE"]);
  });
});
