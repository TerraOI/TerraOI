import { describe, expect, it, vi } from "vitest";

import { DOCX_MEDIA, XLSX_MEDIA } from "@/platform/knowledge/object-validator";

import { CHUNK_ONE, ORG_COMPANY1, SOURCE_VERSION_PUBLIC, USER_ACCESS_TOKEN, contextFor } from "./chat-fixtures";
import { citedSourceHeaders, openCitedSource } from "./cited-source";

/** Decisions only, over an injected `fetch`; `cited-source.loopback.test.ts` asserts the real socket. */

const OBJECT_REF = `knowledge/${ORG_COMPANY1}/uploads/38000000-0000-4000-8000-000000000001/object`;

function row(mediaType: unknown, objectRef: unknown = OBJECT_REF) {
  return { o_source_version_id: SOURCE_VERSION_PUBLIC, o_object_ref: objectRef, o_media_type: mediaType };
}

/** The first call answers the RPC, the second Storage. */
function open(rpcBody: unknown, storage: () => Response = () => new Response("bytes"), chunkId = CHUNK_ONE) {
  const fetchImpl = vi.fn(async (url: string) => (url.includes("/rpc/") ? Response.json(rpcBody) : storage()));
  const result = openCitedSource(contextFor(), USER_ACCESS_TOKEN, chunkId, {
    supabaseUrl: "https://project.example",
    publishableKey: "synthetic-publishable-key-not-a-real-key",
    fetchImpl,
  });
  return { fetchImpl, result };
}

describe("citedSourceHeaders", () => {
  it.each([
    ["application/pdf", "source.pdf"],
    ["image/png", "source.png"],
    ["image/jpeg", "source.jpg"],
  ])("%s is inline and sandboxed", (mediaType, filename) => {
    expect(citedSourceHeaders(mediaType)).toEqual({
      "content-type": mediaType,
      "content-disposition": `inline; filename="${filename}"`,
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
  });

  it.each([
    ["text/html", "source"],
    ["image/svg+xml", "source"],
    ["application/xhtml+xml", "source"],
    ["application/x-unknown", "source"],
    ["", "source"],
    ["constructor", "source"],
    // Near misses of an allow-listed type are not that type.
    ["application/pdf; charset=utf-8", "source"],
    ["APPLICATION/PDF", "source"],
    ['image/png"\r\nset-cookie: a=b', "source"],
    ["image/tiff", "source.tiff"],
    ["image/heic", "source.heic"],
    [DOCX_MEDIA, "source.docx"],
    [XLSX_MEDIA, "source.xlsx"],
  ])("%j is an attachment of no declared type", (mediaType, filename) => {
    expect(citedSourceHeaders(mediaType)).toEqual({
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${filename}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
  });
});

describe("openCitedSource", () => {
  it("a null media type is no_file, and Storage is never asked", async () => {
    const { fetchImpl, result } = open([row(null)]);
    expect(await result).toEqual({ kind: "no_file" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("no row is not_available, and Storage is never asked", async () => {
    const { fetchImpl, result } = open([]);
    expect(await result).toEqual({ kind: "not_available" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["", "claim-1", "../../secrets", `${CHUNK_ONE}x`])(
    "a forged id %j reads exactly like an unknown one and is not dialled",
    async (chunkId) => {
      const { fetchImpl, result } = open([row("application/pdf")], undefined, chunkId);
      expect(await result).toEqual({ kind: "not_available" });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["null", null],
    ["an object", row("application/pdf")],
    ["two rows", [row("application/pdf"), row("application/pdf")]],
    ["a missing media type", [{ o_source_version_id: SOURCE_VERSION_PUBLIC, o_object_ref: OBJECT_REF }]],
    ["an empty key", [row("application/pdf", "")]],
    ["a key that climbs out of the bucket", [row("application/pdf", "../other-bucket/object")]],
  ])("%s from the RPC is a failure, never 'not available', and Storage is not asked", async (_name, body) => {
    const { fetchImpl, result } = open(body);
    expect(await result).toEqual({ kind: "failed", reason: "invalid_response" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([204, 206, 302, 400, 401, 403, 404, 500])("Storage %i is a failure that carries nothing of it", async (status) => {
    // A body wherever HTTP allows one, so that only the status can refuse it: a 206 is part of a file.
    const body = status === 204 ? null : "partial synthetic bytes";
    const { result } = open([row("application/pdf")], () => new Response(body, { status, headers: { location: "/x" } }));
    expect(await result).toEqual({ kind: "failed", reason: "storage" });
  });

  it("a deployment with no Supabase URL fails before anything is dialled", async () => {
    const fetchImpl = vi.fn();
    const result = await openCitedSource(contextFor(), USER_ACCESS_TOKEN, CHUNK_ONE, {
      supabaseUrl: undefined,
      publishableKey: "synthetic-publishable-key-not-a-real-key",
      fetchImpl,
    });
    expect(result).toEqual({ kind: "failed", reason: "not_configured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
