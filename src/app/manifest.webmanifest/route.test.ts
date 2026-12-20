import { afterEach, describe, expect, it, vi } from "vitest";

/** Worker bindings for the tests that need them; null keeps the default "no Cloudflare context". */
let cloudflareEnv: Record<string, string> | null = null;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (cloudflareEnv !== null) return { env: cloudflareEnv };
    throw new Error("no Cloudflare context in tests");
  },
}));

import { checkProductContent } from "@/platform/branding/brand-modes";
import { platformBrand } from "@/platform/branding/kit-brand";
import type { BrandSourceReader } from "@/platform/branding/load-tenant-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";
import {
  WEB_MANIFEST_CACHE_CONTROL,
  WEB_MANIFEST_CONTENT_TYPE,
  serveWebManifest,
  webManifestFor,
} from "@/platform/branding/web-manifest";

import { GET } from "./route";

// T-204 "manifest and icon routes" (plan §5.1 line 271: "browser titles/social metadata,
// manifest/icon behavior"). The manifest is one more `metadata` surface: built from the same F04
// brand the shell renders, for the host in the routed request URL only (ADR-0006 rule 3).
//
// The tests for `src/platform/branding/web-manifest.ts` live here, beside the route, because
// `branding-boundary.test.ts` pins the number of test files under `src/platform/branding/`.

afterEach(() => {
  cloudflareEnv = null;
  vi.unstubAllGlobals();
});

const COMPANY1 = "company1.terraoi.app";
const COMPANY2 = "company2.terraoi.app";

/** A synthetic tenant brand source (Company1/Company2 fixtures only). */
function source(displayName: string, overrides: Partial<BrandSource> = {}): BrandSource {
  return {
    mode: "customer",
    displayName,
    descriptor: "Operational Intelligence",
    tagline: `${displayName} operations.`,
    favicon: { path: "7/favicon.png", bytes: 1024 },
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: false,
    supportLabel: "Contact your workspace administrator",
    reportOwner: displayName,
    emailSenderName: `${displayName} Workspace`,
    documentPrefix: "C1OPS",
    ...overrides,
  };
}

function loaded(host: string, input: BrandSource): LoadedBrand {
  const parsed = parseTenantBrand(host, input);
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

/** A reader that knows one brand row per host and records every host it was asked for. */
function reader(rows: Record<string, unknown>, options: { throws?: boolean } = {}) {
  const asked: string[] = [];
  const read: BrandSourceReader = async (host) => {
    asked.push(host);
    if (options.throws) throw new Error("synthetic store failure");
    return rows[host];
  };
  return { read, asked };
}

async function manifestJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe("webManifestFor: the manifest one validated brand produces", () => {
  it("names a customer-mode workspace with its own product, colors and versioned favicon", () => {
    const brand = loaded(COMPANY1, source("Company1"));
    const manifest = webManifestFor(brand);
    expect(manifest).toEqual({
      name: "Company1",
      short_name: "Company1",
      description: "Operational Intelligence",
      start_url: "/",
      scope: "/",
      theme_color: "#183B66",
      background_color: "#FFFFFF",
      icons: [{ src: "/brand-assets/7/favicon.png", type: "image/png" }],
    });
    const text = JSON.stringify(manifest);
    expect(text).not.toMatch(/terraoi/i);
    expect(checkProductContent(brand, "metadata", text).ok).toBe(true);
  });

  it("marks an SVG favicon as scalable", () => {
    const brand = loaded(COMPANY1, source("Company1", { favicon: { path: "7/favicon.svg", bytes: 512 } }));
    expect(webManifestFor(brand).icons).toEqual([{ src: "/brand-assets/7/favicon.svg", type: "image/svg+xml", sizes: "any" }]);
  });

  it("falls back to the versioned logo when there is no favicon", () => {
    const brand = loaded(COMPANY1, source("Company1", { favicon: undefined, logo: { path: "3/logo.ico", bytes: 512 } }));
    expect(webManifestFor(brand).icons).toEqual([{ src: "/brand-assets/3/logo.ico", type: "image/x-icon" }]);
  });

  it("omits icons rather than inventing a path when the brand has no versioned asset", () => {
    const noAsset = loaded(COMPANY1, source("Company1", { favicon: undefined }));
    expect(webManifestFor(noAsset)).not.toHaveProperty("icons");
    const unversioned = loaded(COMPANY1, source("Company1", { favicon: { path: "assets/favicon.png", bytes: 1024 } }));
    expect(webManifestFor(unversioned)).not.toHaveProperty("icons");
  });

  it("gives the platform brand its own name and its icon from the FAQ-0008 kit copy", () => {
    const brand = platformBrand();
    const manifest = webManifestFor(brand);
    expect(manifest.name).toBe(brand.displayName);
    expect(manifest.theme_color).toBe(brand.primary);
    expect(manifest.icons).toEqual([{ src: `/brand/${brand.faviconPath}`, type: "image/svg+xml", sizes: "any" }]);
  });
});

describe("serveWebManifest: GET /manifest.webmanifest", () => {
  it("serves the manifest as application/manifest+json, uncached and unsniffable", async () => {
    const { read } = reader({ [COMPANY1]: source("Company1") });
    const response = await serveWebManifest(new Request(`https://${COMPANY1}/manifest.webmanifest`), { readSource: read });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(WEB_MANIFEST_CONTENT_TYPE);
    expect(WEB_MANIFEST_CONTENT_TYPE).toBe("application/manifest+json");
    expect(response.headers.get("cache-control")).toBe(WEB_MANIFEST_CACHE_CONTROL);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await manifestJson(response)).name).toBe("Company1");
  });

  it("never serves company1's manifest on company2's host", async () => {
    const { read, asked } = reader({
      [COMPANY1]: source("Company1"),
      [COMPANY2]: source("Company2", { favicon: { path: "9/favicon.png", bytes: 1024 }, primary: "#0B3D2E" }),
    });
    const body = await manifestJson(
      await serveWebManifest(new Request(`https://${COMPANY2}/manifest.webmanifest`), { readSource: read }),
    );
    expect(asked).toEqual([COMPANY2]);
    expect(body.name).toBe("Company2");
    expect(body.theme_color).toBe("#0B3D2E");
    expect(body.icons).toEqual([{ src: "/brand-assets/9/favicon.png", type: "image/png" }]);
    expect(JSON.stringify(body)).not.toContain("Company1");
  });

  it("takes the host from the routed URL only: no Host, forwarded or routed-host header, query or cookie", async () => {
    const { read, asked } = reader({ [COMPANY1]: source("Company1"), [COMPANY2]: source("Company2") });
    const request = new Request(`https://${COMPANY2}/manifest.webmanifest?brand=company1&host=${COMPANY1}`, {
      headers: {
        host: COMPANY1,
        "x-forwarded-host": COMPANY1,
        "x-toi-routed-host": COMPANY1,
        cookie: `brand=company1; host=${COMPANY1}`,
      },
    });
    const body = await manifestJson(await serveWebManifest(request, { readSource: read }));
    expect(asked).toEqual([COMPANY2]);
    expect(body.name).toBe("Company2");
  });

  it.each([
    ["a refused (invalid) brand row", reader({ [COMPANY1]: source("Company1", { primary: "not-a-color" }) })],
    ["a missing brand row", reader({})],
    ["a failed brand read", reader({}, { throws: true })],
  ])("falls back to the platform manifest on %s", async (_label, { read }) => {
    const response = await serveWebManifest(new Request(`https://${COMPANY1}/manifest.webmanifest`), { readSource: read });
    expect(response.status).toBe(200);
    expect(await manifestJson(response)).toEqual(webManifestFor(platformBrand()));
  });

  it.each([
    ["an unrecognized host", "https://evil.example.co.uk/manifest.webmanifest"],
    ["an explicit port", `https://${COMPANY1}:8443/manifest.webmanifest`],
    ["a preview alias", "https://terraoi.workers.dev/manifest.webmanifest"],
  ])("serves the platform manifest without reading a row for %s", async (_label, url) => {
    const { read, asked } = reader({ [COMPANY1]: source("Company1") });
    const response = await serveWebManifest(new Request(url), { readSource: read });
    expect(asked).toEqual([]);
    expect(await manifestJson(response)).toEqual(webManifestFor(platformBrand()));
  });
});

describe("GET /manifest.webmanifest (route wiring)", () => {
  it("serves the platform manifest when the Worker bindings are missing", async () => {
    const response = await GET(new Request(`https://${COMPANY1}/manifest.webmanifest`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(WEB_MANIFEST_CONTENT_TYPE);
    expect(await manifestJson(response)).toEqual(webManifestFor(platformBrand()));
  });

  it("reads the brand row for the URL host with the publishable key only", async () => {
    cloudflareEnv = {
      SUPABASE_URL: "https://brand-project.supabase.test/",
      SUPABASE_ANON_KEY: "anon-publishable-key",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key-never-sent",
    };
    const fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await GET(
      new Request(`https://${COMPANY2}/manifest.webmanifest`, {
        headers: { host: COMPANY1, "x-forwarded-host": COMPANY1 },
      }),
    );
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://brand-project.supabase.test/rest/v1/rpc/load_public_brand");
    expect(JSON.parse(init.body as string)).toEqual({ p_host: COMPANY2 });
    expect(init.headers).toMatchObject({ apikey: "anon-publishable-key" });
    expect(JSON.stringify(init)).not.toContain("service-role-key-never-sent");
  });
});
