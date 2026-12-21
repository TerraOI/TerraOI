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

  // The read always asks for a range from byte 0, and no byte 0 exists in an object of no bytes: a
  // server that honours Range answers 416. That is an empty object, not a Storage outage, and capture
  // has to see it as one to refuse the upload as `empty_object` rather than ask for a retry forever.
  it("reads a zero-byte object as ok and empty when Storage answers the range with 416", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 416, headers: { "content-range": "bytes */0" } }),
    );
    const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl });
    await expect(store.readBounded("knowledge/org/uploads/id/object", 100)).resolves.toEqual({
      status: "ok",
      bytes: new Uint8Array(0),
    });
    // The premise of that reading: the range starts at the first byte.
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get("range")).toBe("bytes=0-100");
  });

  it("still throws storage_read_failed on a status that says nothing about the object", async () => {
    for (const status of [401, 403, 500, 503]) {
      const fetchImpl = vi.fn(async () => new Response(null, { status }));
      const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl });
      await expect(store.readBounded("knowledge/org/uploads/id/object", 100), String(status)).rejects.toThrow(
        "storage_read_failed",
      );
    }
  });
});

describe("createSupabaseObjectStore.remove (#40 item 5)", () => {
  type Call = [string, RequestInit];
  function stub(status: number) {
    return vi.fn<typeof fetch>(async () => new Response("{}", { status }));
  }

  it("sends DELETE to the knowledge bucket path, each segment encoded, with only the caller's Bearer", async () => {
    const fetchImpl = stub(200);
    const store = createSupabaseObjectStore({ supabaseUrl: `${URL}/`, accessToken: TOKEN, fetchImpl });
    await expect(store.remove("knowledge/org 1/uploads/id#2/object")).resolves.toEqual({ status: "removed" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as Call;
    expect(url).toBe(`${URL}/storage/v1/object/${KNOWLEDGE_STORAGE_BUCKET}/knowledge/org%201/uploads/id%232/object`);
    expect(init.method).toBe("DELETE");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    // Same header policy as readBounded (#366 status): the Bearer only, no apikey, no service role.
    expect([...headers.keys()]).toEqual(["authorization"]);
    expect(init.body).toBeUndefined();
  });

  it("maps 404 and 400 to missing", async () => {
    for (const status of [404, 400]) {
      const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl: stub(status) });
      await expect(store.remove("knowledge/org/uploads/id/object"), String(status)).resolves.toEqual({ status: "missing" });
    }
  });

  it("throws storage_delete_failed on any other status, naming neither the key nor the token", async () => {
    for (const status of [401, 403, 500, 503]) {
      const store = createSupabaseObjectStore({ supabaseUrl: URL, accessToken: TOKEN, fetchImpl: stub(status) });
      const error = await store.remove("knowledge/org/uploads/secret-id/object").then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(error?.message, String(status)).toBe("storage_delete_failed");
      expect(String(error?.message)).not.toContain("secret-id");
      expect(String(error?.message)).not.toContain(TOKEN);
    }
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
