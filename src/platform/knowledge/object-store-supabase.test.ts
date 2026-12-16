import { describe, expect, it, vi } from "vitest";

import { createSignedUploadUrl, createSupabaseObjectStore, KNOWLEDGE_STORAGE_BUCKET } from "./object-store-supabase";

const TOKEN = "eyJhbGciOiJub25lIn0.e30.synthetic";
const URL = "https://example.supabase.test";

describe("createSupabaseObjectStore (#38)", () => {
  it("returns missing on 404", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
    const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl });
    await expect(store.readBounded("knowledge/org/uploads/id/object", 100)).resolves.toEqual({ status: "missing" });
    expect(fetchImpl).toHaveBeenCalled();
    const calledUrl = String((fetchImpl.mock.calls as unknown as Array<[unknown]>)[0]?.[0] ?? "");
    expect(calledUrl).toContain(`/object/authenticated/${KNOWLEDGE_STORAGE_BUCKET}/`);
  });

  it("returns oversize when the body exceeds the bound", async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
    const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl });
    await expect(store.readBounded("knowledge/org/uploads/id/object", 2)).resolves.toEqual({
      status: "oversize",
      sizeBytes: 4,
    });
  });

  it("returns ok bytes under the bound", async () => {
    const bytes = new Uint8Array([9, 8, 7]);
    const fetchImpl = vi.fn(async () => new Response(bytes, { status: 200 }));
    const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl });
    await expect(store.readBounded("knowledge/org/uploads/id/object", 10)).resolves.toEqual({ status: "ok", bytes });
  });
});

describe("createSignedUploadUrl (#38)", () => {
  function signWith(url: string, supabaseUrl: string = URL) {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ url }), { status: 200 }));
    return createSignedUploadUrl({
      supabaseUrl,
      accessToken: TOKEN,
      objectRef: "knowledge/org/uploads/id/object",
      fetchImpl,
    });
  }

  // Real Storage answers with a path relative to `/storage/v1`, not to the project root.
  it("joins Storage's relative path onto the storage base", async () => {
    const signed = await signWith("/object/upload/sign/knowledge/path?token=t");
    expect(signed?.uploadUrl).toBe(`${URL}/storage/v1/object/upload/sign/knowledge/path?token=t`);
  });

  it("joins a relative path without a leading slash, and ignores a trailing slash on the project URL", async () => {
    const signed = await signWith("object/upload/sign/knowledge/path?token=t", `${URL}/`);
    expect(signed?.uploadUrl).toBe(`${URL}/storage/v1/object/upload/sign/knowledge/path?token=t`);
  });

  it("does not prefix a path that already carries /storage/v1/", async () => {
    const signed = await signWith("/storage/v1/object/upload/sign/knowledge/path?token=t");
    expect(signed?.uploadUrl).toBe(`${URL}/storage/v1/object/upload/sign/knowledge/path?token=t`);
  });

  it("keeps an absolute URL on the project's own origin", async () => {
    const absolute = `${URL}/storage/v1/object/upload/sign/knowledge/path?token=t`;
    await expect(signWith(absolute)).resolves.toMatchObject({ uploadUrl: absolute });
  });

  it("refuses an absolute URL on another origin", async () => {
    await expect(
      signWith("https://elsewhere.example.test/storage/v1/object/upload/sign/knowledge/path?token=t"),
    ).resolves.toBeNull();
    // Same host on plain http is another origin too.
    await expect(
      signWith("http://example.supabase.test/storage/v1/object/upload/sign/knowledge/path?token=t"),
    ).resolves.toBeNull();
  });

  it("returns null when Storage refuses", async () => {
    const fetchImpl = vi.fn(async () => new Response("no", { status: 403 }));
    await expect(
      createSignedUploadUrl({
        supabaseUrl: URL,
        accessToken: TOKEN,
        objectRef: "knowledge/org/uploads/id/object",
        fetchImpl,
      }),
    ).resolves.toBeNull();
  });
});
