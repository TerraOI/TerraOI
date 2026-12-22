import { describe, expect, it, vi } from "vitest";

import { platformBrand } from "./kit-brand";
import { loadTenantBrand } from "./load-tenant-brand";
import { brandAssetUrl, brandSourceReader, BrandSourceFailure, readBrandAsset } from "./brand-source";

// The port `load-tenant-brand.ts` injected, fed with the real projection
// (`load_public_brand(text)` from 20261116210000_brand_config.sql). The row below is that
// projection's out-parameters, written by hand so a change to either side fails here rather than in
// a staging render.

const ROW = {
  mode: "customer",
  display_name: "Company1 Geotechnics",
  descriptor: "Operational Intelligence",
  tagline: "Field data, answered",
  primary_color: "#007F78",
  on_primary_color: "#FFFFFF",
  accent_color: "#A48748",
  logo_path: "1/logo.svg",
  logo_bytes: 43,
  favicon_path: "1/favicon.ico",
  favicon_bytes: 4,
  support_label: "Contact your workspace administrator",
  support_url: "https://support.company1.example/help",
  report_owner: "Company1 Geotechnics",
  email_sender_name: "Company1 Geotechnics",
  document_prefix: "CO1",
  show_powered_by: false,
};

const env = { SUPABASE_URL: "https://synthetic.supabase.co", SUPABASE_ANON_KEY: "synthetic-anon-key" };

interface Captured {
  url: string;
  init: RequestInit;
}

function fetchReturning(payload: unknown, options: { status?: number } = {}) {
  const calls: Captured[] = [];
  const impl = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url: input, init: init ?? {} });
    const status = options.status ?? 200;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { impl, calls };
}

describe("brandSourceReader: the port F04 was waiting for", () => {
  it("maps the SQL projection onto the contract, in one place (ADR-0001)", async () => {
    const { impl, calls } = fetchReturning([ROW]);
    const source = await brandSourceReader(env, { fetchImpl: impl })("company1.terraoi.app");
    expect(source).toMatchObject({
      mode: "customer",
      displayName: "Company1 Geotechnics",
      primary: "#007F78",
      logo: { path: "1/logo.svg", bytes: 43 },
      favicon: { path: "1/favicon.ico", bytes: 4 },
      showPoweredBy: false,
    });
    // snake_case stays in SQL-land: nothing below this file should see a column name.
    expect(JSON.stringify(source)).not.toContain("_");
    expect(calls[0]?.url).toBe("https://synthetic.supabase.co/rest/v1/rpc/load_public_brand");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ p_host: "company1.terraoi.app" });
  });

  it("reads with the publishable key only, never a service-role key (§4.2)", async () => {
    const { impl, calls } = fetchReturning([ROW]);
    await brandSourceReader({ ...env, SUPABASE_SERVICE_ROLE_KEY: "poison-service-role-key" } as typeof env,
      { fetchImpl: impl })("company1.terraoi.app");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.apikey).toBe("synthetic-anon-key");
    expect(headers.authorization).toBe("Bearer synthetic-anon-key");
    expect(JSON.stringify(headers)).not.toContain("poison");
  });

  it("answers undefined for no row, which is the packet's failure box rather than an error", async () => {
    const { impl } = fetchReturning([]);
    await expect(brandSourceReader(env, { fetchImpl: impl })("company1.terraoi.app")).resolves.toBeUndefined();
  });

  it.each([
    ["two rows for one host", [ROW, ROW]],
    ["an unexpected column", { ...ROW, organisation_id: "11111111-1111-4111-8111-111111111111" }],
    ["a legal_name the public projection must never return", { ...ROW, legal_name: "Company1 Pty Ltd" }],
    ["a path without its size", { ...ROW, logo_bytes: null }],
    ["an unversioned path", { ...ROW, logo_path: "logo.svg" }],
    ["a stem longer than the SQL CHECK", { ...ROW, logo_path: "1/" + ("a" + "b".repeat(100) + ".svg") }],
    ["a disallowed extension", { ...ROW, logo_path: "1/logo.html" }],
    ["an over-64-KiB size", { ...ROW, logo_bytes: 65_537 }],
    ["a mode outside tenant configuration", { ...ROW, mode: "terraoi" }],
  ])("refuses %s instead of trusting the row", async (_label, payload) => {
    const { impl } = fetchReturning(Array.isArray(payload) ? payload : [payload]);
    await expect(brandSourceReader(env, { fetchImpl: impl })("company1.terraoi.app")).rejects.toBeInstanceOf(BrandSourceFailure);
  });

  it("refuses a deployment with no bindings, rather than reading some default tenant", async () => {
    const { impl } = fetchReturning([ROW]);
    await expect(brandSourceReader({}, { fetchImpl: impl })("company1.terraoi.app")).rejects.toBeInstanceOf(BrandSourceFailure);
  });

  it("refuses a non-2xx read", async () => {
    const { impl } = fetchReturning({ message: "synthetic" }, { status: 500 });
    await expect(brandSourceReader(env, { fetchImpl: impl })("company1.terraoi.app")).rejects.toBeInstanceOf(BrandSourceFailure);
  });
});

describe("loadTenantBrand over the real reader (F04 wired up)", () => {
  it("resolves a tenant-brand origin from a host, with the versioned asset path", async () => {
    const { impl } = fetchReturning([ROW]);
    const resolved = await loadTenantBrand({
      host: "company1.terraoi.app",
      readSource: brandSourceReader(env, { fetchImpl: impl }),
    });
    expect(resolved.origin).toBe("tenant");
    expect(resolved.fallback).toBeNull();
    expect(resolved.brand.host).toBe("company1.terraoi.app");
    expect(resolved.brand.logoPath).toBe("1/logo.svg");
    expect(brandAssetUrl(resolved.brand.logoPath)).toBe("/brand-assets/1/logo.svg");
  });

  it("falls back to platform branding when the read throws, and never caches identity data", async () => {
    const broken = fetchReturning([{ nope: true }]);
    const resolved = await loadTenantBrand({
      host: "company1.terraoi.app",
      readSource: brandSourceReader(env, { fetchImpl: broken.impl }),
      cache: true,
    });
    expect(resolved.origin).toBe("platform");
    // The reader throws, and a throw is a failed read rather than a malformed row: the loader's
    // `source_error` reason, with platform branding and an admin-visible note.
    expect(resolved.fallback?.reason).toBe("source_error");

    const working = fetchReturning([ROW]);
    const ok = await loadTenantBrand({
      host: "company2.terraoi.app",
      readSource: brandSourceReader(env, { fetchImpl: working.impl }),
      cache: { maxEntries: 8 },
    });
    expect(ok.origin).toBe("tenant");
    // #119 owns the cache instance (per-isolate, created per load today), so what this slice proves
    // is what can enter it: a value that carries no organisation id, membership or user field.
    const serialized = JSON.stringify(ok);
    expect(serialized).not.toMatch(/organisation/i);
    expect(serialized).not.toMatch(/member/i);
    expect(serialized).not.toMatch(/user/i);
    expect(serialized).toContain("company2.terraoi.app");
  });
});

describe("a stalled brand read is bounded, and ends as the source_error fallback", () => {
  /** A fetch that never answers: it settles only when the signal it was handed aborts. */
  function stalledFetch() {
    const signals: (AbortSignal | null | undefined)[] = [];
    const impl = (_input: string, init?: RequestInit): Promise<Response> => {
      signals.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === null || signal === undefined) return;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason));
      });
    };
    return { impl, signals };
  }

  function timeoutThatHasAlreadyFired() {
    return vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => AbortSignal.abort(new DOMException("synthetic timeout", "TimeoutError")));
  }

  it("hands the request a timeout signal, and its abort is source_error with platform branding", async () => {
    const timeout = timeoutThatHasAlreadyFired();
    try {
      const { impl, signals } = stalledFetch();
      const resolved = await loadTenantBrand({
        host: "company1.terraoi.app",
        readSource: brandSourceReader(env, { fetchImpl: impl }),
      });
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(signals).toHaveLength(1);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(resolved.origin).toBe("platform");
      expect(resolved.fallback?.reason).toBe("source_error");
    } finally {
      timeout.mockRestore();
    }
  });

  it("bounds the asset read the same way", async () => {
    const timeout = timeoutThatHasAlreadyFired();
    try {
      const { impl, signals } = stalledFetch();
      await expect(
        readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.svg" }, { fetchImpl: impl }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(signals[0]).toBeInstanceOf(AbortSignal);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("the PostgREST base the brand reader dials (#325, R-5)", () => {
  // `SUPABASE_URL` is the project root (Auth answers at `/auth/v1`); PostgREST answers at `/rest/v1`.
  // Dialling `<root>/rpc/...` is a 404 in every real deployment, which `loadTenantBrand` turns into
  // the `source_error` fallback, so every tenant host would silently render platform branding.
  const ASSET_ROW = { content_type: "image/svg+xml", content_base64: "PHN2Zy8+", byte_size: 6 };
  const ASSET_INPUT = { host: "company1.terraoi.app", configVersion: "1", name: "logo.svg" };

  it.each([
    ["the project root", "https://synthetic.supabase.co"],
    ["the project root with a trailing slash", "https://synthetic.supabase.co/"],
    ["a URL that already ends in /rest/v1", "https://synthetic.supabase.co/rest/v1"],
    ["a URL that already ends in /rest/v1/", "https://synthetic.supabase.co/rest/v1/"],
  ])("dials /rest/v1/rpc/load_public_brand exactly once under %s", async (_label, supabaseUrl) => {
    const { impl, calls } = fetchReturning([ROW]);
    await brandSourceReader({ ...env, SUPABASE_URL: supabaseUrl }, { fetchImpl: impl })("company1.terraoi.app");
    expect(calls.map((call) => call.url)).toEqual(["https://synthetic.supabase.co/rest/v1/rpc/load_public_brand"]);
  });

  it.each([
    ["the project root", "https://synthetic.supabase.co"],
    ["a URL that already ends in /rest/v1", "https://synthetic.supabase.co/rest/v1"],
  ])("dials /rest/v1/rpc/load_public_brand_asset exactly once under %s", async (_label, supabaseUrl) => {
    const { impl, calls } = fetchReturning([ASSET_ROW]);
    await readBrandAsset({ ...env, SUPABASE_URL: supabaseUrl }, ASSET_INPUT, { fetchImpl: impl });
    expect(calls.map((call) => call.url)).toEqual(["https://synthetic.supabase.co/rest/v1/rpc/load_public_brand_asset"]);
  });

  it("still refuses a missing SUPABASE_URL before any request is made", async () => {
    const { impl, calls } = fetchReturning([ROW]);
    await expect(brandSourceReader({ ...env, SUPABASE_URL: "" }, { fetchImpl: impl })("company1.terraoi.app"))
      .rejects.toBeInstanceOf(BrandSourceFailure);
    expect(calls).toHaveLength(0);
  });
});

describe("readBrandAsset", () => {
  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

  it("decodes the base64 body and keeps the declared size honest", async () => {
    const { impl, calls } = fetchReturning([
      { content_type: "image/svg+xml", content_base64: "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=", byte_size: svgBytes.length },
    ]);
    const asset = await readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.svg" }, { fetchImpl: impl });
    expect(asset?.contentType).toBe("image/svg+xml");
    expect(Array.from(asset?.bytes ?? [])).toEqual(Array.from(svgBytes));
    expect(calls[0]?.url).toBe("https://synthetic.supabase.co/rest/v1/rpc/load_public_brand_asset");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ p_host: "company1.terraoi.app", p_config_version: 1, p_name: "logo.svg" });
  });

  it.each([
    ["a declared size that does not match the bytes", { content_type: "image/svg+xml", content_base64: "PHN2Zy8+", byte_size: 999 }],
    ["a content type outside the allowed set", { content_type: "text/html", content_base64: "PHN2Zy8+", byte_size: 6 }],
    ["an oversized row", { content_type: "image/png", content_base64: "AAAA", byte_size: 65_537 }],
    ["an unexpected column", { content_type: "image/png", content_base64: "AAAA", byte_size: 3, organisation_id: "x" }],
  ])("refuses %s", async (_label, row) => {
    const { impl } = fetchReturning([row]);
    await expect(readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.png" }, { fetchImpl: impl }))
      .rejects.toBeInstanceOf(BrandSourceFailure);
  });

  /** Base64 as PostgreSQL's `encode(bytea, 'base64')` writes it: a newline after every 76 characters. */
  function postgresBase64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/.{76}/g, "$&\n");
  }

  it("decodes an asset long enough for the database to wrap its base64 across lines", async () => {
    const bytes = Uint8Array.from({ length: 230 }, (_, index) => (index * 7 + 3) % 256);
    const wrapped = postgresBase64(bytes);
    expect(wrapped.split("\n").map((line) => line.length)).toEqual([76, 76, 76, 76, 4]);
    const { impl } = fetchReturning([{ content_type: "image/png", content_base64: wrapped, byte_size: bytes.length }]);
    const asset = await readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.png" }, { fetchImpl: impl });
    expect(Array.from(asset?.bytes ?? [])).toEqual(Array.from(bytes));
  });

  it("decodes the shortest asset the database wraps: 57 bytes, one line break", async () => {
    const bytes = Uint8Array.from({ length: 57 }, (_, index) => 255 - index);
    const wrapped = postgresBase64(bytes);
    expect(wrapped).toHaveLength(77);
    expect(wrapped.endsWith("\n")).toBe(true);
    const { impl } = fetchReturning([{ content_type: "image/x-icon", content_base64: wrapped, byte_size: bytes.length }]);
    const asset = await readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "favicon.ico" }, { fetchImpl: impl });
    expect(Array.from(asset?.bytes ?? [])).toEqual(Array.from(bytes));
  });

  it.each([
    ["a character outside the base64 alphabet", "PHN2*y8+"],
    ["a wrapped body with a character outside the alphabet", "PHN2\nZy8_"],
    ["padding in the middle of a wrapped body", "PHN2Zy8=\nPHN2"],
  ])("still refuses %s", async (_label, content) => {
    const { impl } = fetchReturning([{ content_type: "image/svg+xml", content_base64: content, byte_size: 6 }]);
    await expect(readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.svg" }, { fetchImpl: impl }))
      .rejects.toBeInstanceOf(BrandSourceFailure);
  });

  it("line breaks do not excuse a body shorter than its declared size", async () => {
    const bytes = Uint8Array.from({ length: 230 }, (_, index) => index);
    const truncated = postgresBase64(bytes).slice(0, 77 * 2);
    const { impl } = fetchReturning([{ content_type: "image/png", content_base64: truncated, byte_size: bytes.length }]);
    await expect(readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.png" }, { fetchImpl: impl }))
      .rejects.toBeInstanceOf(BrandSourceFailure);
  });

  it("returns undefined for no row, which the route answers as the shared 404", async () => {
    const { impl } = fetchReturning([]);
    await expect(readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "nope.png" }, { fetchImpl: impl }))
      .resolves.toBeUndefined();
  });
});

describe("brandAssetUrl", () => {
  it("prefixes a versioned path and refuses anything else", () => {
    expect(brandAssetUrl("12/logo.svg")).toBe("/brand-assets/12/logo.svg");
    expect(brandAssetUrl(null)).toBeNull();
    expect(brandAssetUrl("logo.svg")).toBeNull();
    expect(brandAssetUrl("../1/logo.svg")).toBeNull();
    expect(brandAssetUrl("https://company2.terraoi.app/brand-assets/1/logo.svg")).toBeNull();
  });

  it("serves the platform brand's own artwork from the kit copy, and no other kit path", () => {
    const { logoPath, faviconPath } = platformBrand();
    expect(brandAssetUrl(logoPath)).toBe(`/brand/${logoPath}`);
    expect(brandAssetUrl(faviconPath)).toBe(`/brand/${faviconPath}`);
    expect(brandAssetUrl("v0.0.0/svg/terraoi-logo-color.svg")).toBeNull();
    expect(brandAssetUrl(logoPath?.replace("color", "black") ?? null)).toBeNull();
  });

  it.each(["powered", "customer"])("refuses a %s tenant row that names the platform's artwork", async (mode) => {
    // White-label: a row may only name that tenant's own `<configVersion>/<name>` asset.
    const row = { ...ROW, mode, show_powered_by: mode === "powered" };
    for (const overrides of [{ logo_path: platformBrand().logoPath }, { favicon_path: platformBrand().faviconPath, favicon_bytes: 512 }]) {
      const { impl } = fetchReturning([{ ...row, ...overrides }]);
      await expect(brandSourceReader(env, { fetchImpl: impl })("company1.terraoi.app")).rejects.toThrow(BrandSourceFailure);
    }
  });
});

describe("a privileged SUPABASE_ANON_KEY is refused as a missing binding (#385 ruling, FAQ-0027)", () => {
  // Synthetic values only, built here: neither is a real key. The JWT is unsigned and carries its
  // role in the payload (second segment), which is where the shared check reads it.
  const segment = (json: unknown) => Buffer.from(JSON.stringify(json)).toString("base64url");
  const SECRET_PREFIXED = `${["sb", "secret", ""].join("_")}synthetic`; // built at runtime: no secret-shaped literal
  const PRIVILEGED_JWT = `${segment({ alg: "none", typ: "JWT" })}.${segment({ role: "service_role", iss: "synthetic" })}.synthetic-signature`;
  const ASSET_INPUT = { host: "company1.terraoi.app", configVersion: "1", name: "logo.svg" };
  const ASSET_ROW = { content_type: "image/svg+xml", content_base64: "PHN2Zy8+", byte_size: 6 };

  async function failureOf(pending: unknown): Promise<unknown> {
    try {
      await pending;
    } catch (error) {
      return error;
    }
    throw new Error("expected the read to be refused");
  }

  it.each([
    ["an sb_secret_-prefixed value", SECRET_PREFIXED],
    ["an unsigned JWT whose payload role is service_role", PRIVILEGED_JWT],
  ])("brandSourceReader refuses %s with zero fetch calls, and never echoes it", async (_label, key) => {
    const { impl, calls } = fetchReturning([ROW]);
    const error = await failureOf(brandSourceReader({ ...env, SUPABASE_ANON_KEY: key }, { fetchImpl: impl })("company1.terraoi.app"));
    expect(error).toBeInstanceOf(BrandSourceFailure);
    expect(calls).toHaveLength(0);
    expect(String((error as Error).message)).not.toContain(key);
    expect(JSON.stringify(error)).not.toContain(key);
    expect(String((error as Error).stack ?? "")).not.toContain(key);
  });

  it.each([
    ["an sb_secret_-prefixed value", SECRET_PREFIXED],
    ["an unsigned JWT whose payload role is service_role", PRIVILEGED_JWT],
  ])("readBrandAsset refuses %s with zero fetch calls, and never echoes it", async (_label, key) => {
    const { impl, calls } = fetchReturning([ASSET_ROW]);
    const error = await failureOf(readBrandAsset({ ...env, SUPABASE_ANON_KEY: key }, ASSET_INPUT, { fetchImpl: impl }));
    expect(error).toBeInstanceOf(BrandSourceFailure);
    expect(calls).toHaveLength(0);
    expect(String((error as Error).message)).not.toContain(key);
    expect(JSON.stringify(error)).not.toContain(key);
    expect(String((error as Error).stack ?? "")).not.toContain(key);
  });

  it("refuses a padded privileged key too, since the check classifies the trimmed value", async () => {
    const { impl, calls } = fetchReturning([ROW]);
    await expect(brandSourceReader({ ...env, SUPABASE_ANON_KEY: `  ${SECRET_PREFIXED}\n` }, { fetchImpl: impl })("company1.terraoi.app"))
      .rejects.toBeInstanceOf(BrandSourceFailure);
    expect(calls).toHaveLength(0);
  });

  it("gives loadTenantBrand the same source_error fallback a missing binding gives", async () => {
    const { impl, calls } = fetchReturning([ROW]);
    const resolved = await loadTenantBrand({
      host: "company1.terraoi.app",
      readSource: brandSourceReader({ ...env, SUPABASE_ANON_KEY: PRIVILEGED_JWT }, { fetchImpl: impl }),
    });
    expect(resolved.origin).toBe("platform");
    expect(resolved.fallback?.reason).toBe("source_error");
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(resolved)).not.toContain(PRIVILEGED_JWT);
  });

  it("still reads with the existing synthetic publishable key, on both readers", async () => {
    const brand = fetchReturning([ROW]);
    await expect(brandSourceReader(env, { fetchImpl: brand.impl })("company1.terraoi.app")).resolves.toMatchObject({ mode: "customer" });
    expect(brand.calls).toHaveLength(1);
    const asset = fetchReturning([ASSET_ROW]);
    await expect(readBrandAsset(env, ASSET_INPUT, { fetchImpl: asset.impl })).resolves.toMatchObject({ contentType: "image/svg+xml" });
    expect(asset.calls).toHaveLength(1);
  });
});
