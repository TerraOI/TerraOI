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

describe("createSupabaseObjectStore.remove (#40 item 5)", () => {
  type Call = [string, RequestInit];
  function stub(status: number) {
    return vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => new Response("{}", { status }));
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
  it("builds an absolute upload URL from a relative Storage response", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ url: "/storage/v1/object/upload/sign/knowledge/path?token=t" }), { status: 200 }),
    );
    const signed = await createSignedUploadUrl({
      supabaseUrl: URL,
      accessToken: TOKEN,
      objectRef: "knowledge/org/uploads/id/object",
      fetchImpl,
    });
    expect(signed?.uploadUrl).toBe(`${URL}/storage/v1/object/upload/sign/knowledge/path?token=t`);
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
