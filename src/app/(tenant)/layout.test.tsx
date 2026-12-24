// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

let requestHeaders = new Headers();
let pathname = "/login";

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));
/** Worker bindings for the one test that needs them; null keeps the default "no Cloudflare context". */
let cloudflareEnv: Record<string, string> | null = null;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (cloudflareEnv !== null) return { env: cloudflareEnv };
    throw new Error("no Cloudflare context in tests");
  },
}));

const loadTenantBrand = vi.fn();
vi.mock("@/platform/branding/load-tenant-brand", () => ({
  loadTenantBrand: (...args: unknown[]) => loadTenantBrand(...args),
}));

import { checkProductContent } from "@/platform/branding/brand-modes";
import { platformBrand } from "@/platform/branding/kit-brand";
import type { LoadBrandOptions } from "@/platform/branding/load-tenant-brand";
import { verifySessionCsrfToken } from "@/platform/identity/csrf";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";
import TenantLayout, { generateMetadata } from "./layout";

afterEach(() => {
  cleanup();
  requestHeaders = new Headers();
  pathname = "/login";
  loadTenantBrand.mockReset();
  cloudflareEnv = null;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("tenant layout brand host", () => {
  it("loads the brand for the proxy-stamped host and ignores a client host header", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    requestHeaders = new Headers({
      [ROUTED_HOST_HEADER]: "company1.terraoi.app",
      host: "company2.terraoi.app",
    });
    render(await TenantLayout({ children: <p>Login child</p> }));
    expect(loadTenantBrand).toHaveBeenCalledWith({
      host: "company1.terraoi.app",
      readSource: expect.any(Function),
    });
    expect(screen.getByText("Login child")).toBeTruthy();
    expect(screen.queryByText("No services are available.")).toBeNull();
  });

  it("still renders the child when the proxy stamped no host", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    render(await TenantLayout({ children: <p>Login child</p> }));
    expect(loadTenantBrand).toHaveBeenCalledWith({
      host: "",
      readSource: expect.any(Function),
    });
    expect(screen.getByText("Login child")).toBeTruthy();
  });

  it("hands brandSourceReader to the loader (#173 Round 3 N1)", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    render(await TenantLayout({ children: <p>Shell child</p> }));
    const arg = loadTenantBrand.mock.calls[0]?.[0] as { readSource?: unknown };
    expect(typeof arg.readSource).toBe("function");
  });
});

const TENANT_HOST = "company1.terraoi.app";

describe("tenant layout sign-out (#551)", () => {
  const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
  const COOKIE = `__Host-toi_session=${"a".repeat(43)}`;

  async function renderShell(headers: Record<string, string>) {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    cloudflareEnv = { IDENTITY_SESSION_KEY: SECRET };
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST, ...headers });
    pathname = "/chat";
    render(await TenantLayout({ children: <p>Shell child</p> }));
  }

  it("gives the shell a token bound to the visitor's session, good for the whole session", async () => {
    await renderShell({ cookie: COOKIE });
    const form = screen.getByRole("button", { name: "Sign out" }).closest("form");
    const token = (form?.querySelector('input[name="csrf_token"]') as HTMLInputElement).value;
    const now = Math.floor(Date.now() / 1000) + 7 * 3600;
    const check = { token, host: TENANT_HOST, secret: SECRET, now };
    expect(await verifySessionCsrfToken({ ...check, cookieHeader: COOKIE })).toEqual({ ok: true });
    expect((await verifySessionCsrfToken({ ...check, cookieHeader: `__Host-toi_session=${"b".repeat(43)}` })).ok).toBe(false);
  });

  it("offers no sign-out to a visitor with no session", async () => {
    await renderShell({});
    expect(screen.getByText("Shell child")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });
});

describe("tenant layout routing island (#65 category 2, ADR-0004 §7)", () => {
  const routingIslands = () => [...document.querySelectorAll('[data-brand-fact="routing"]')];

  it("hands the shell the brand's host, so every tenant route shows it", async () => {
    loadTenantBrand.mockResolvedValue({ brand: tenantBrand("customer"), origin: "tenant", fallback: null });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST, host: "company2.terraoi.app" });
    pathname = "/chat";
    render(await TenantLayout({ children: <p>Shell child</p> }));
    expect(screen.getByText("No services are available.")).toBeTruthy();
    expect(routingIslands().map((island) => island.textContent)).toEqual([TENANT_HOST]);
  });

  it("shows no routing island when the proxy stamped no host", async () => {
    const actual = await vi.importActual<typeof import("@/platform/branding/load-tenant-brand")>(
      "@/platform/branding/load-tenant-brand",
    );
    loadTenantBrand.mockImplementation((options: LoadBrandOptions) => actual.loadTenantBrand(options));
    requestHeaders = new Headers({ host: TENANT_HOST });
    pathname = "/chat";
    render(await TenantLayout({ children: <p>Shell child</p> }));
    expect(screen.getByText("No services are available.")).toBeTruthy();
    expect(routingIslands()).toHaveLength(0);
  });

  it.each(["10.0.0.1", "a.b.workers.dev"])(
    "keeps a stamp the host parser refuses (%s) as the island beside the platform fallback (#405 N1)",
    async (stamp) => {
      const actual = await vi.importActual<typeof import("@/platform/branding/load-tenant-brand")>(
        "@/platform/branding/load-tenant-brand",
      );
      loadTenantBrand.mockImplementation((options: LoadBrandOptions) => actual.loadTenantBrand(options));
      requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: stamp });
      pathname = "/chat";
      render(await TenantLayout({ children: <p>Shell child</p> }));
      const resolved = await loadTenantBrand.mock.results[0]?.value;
      expect(resolved.origin).toBe("platform");
      expect(resolved.fallback?.reason).toBe("unknown_host");
      expect(routingIslands().map((island) => island.textContent)).toEqual([stamp]);
    },
  );

  it("shows no routing island for a stamp shellHost refuses as non-bare (#405 N1)", async () => {
    const actual = await vi.importActual<typeof import("@/platform/branding/load-tenant-brand")>(
      "@/platform/branding/load-tenant-brand",
    );
    loadTenantBrand.mockImplementation((options: LoadBrandOptions) => actual.loadTenantBrand(options));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: `${TENANT_HOST}/x` });
    pathname = "/chat";
    render(await TenantLayout({ children: <p>Shell child</p> }));
    expect(screen.getByText("No services are available.")).toBeTruthy();
    expect(routingIslands()).toHaveLength(0);
  });
});

/** A validated tenant brand (synthetic Company1 fixture) with a versioned favicon path (FAQ-0008). */
function tenantBrand(mode: "powered" | "customer", overrides: Partial<BrandSource> = {}): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, {
    mode,
    displayName: "Company1",
    descriptor: "Operational Intelligence",
    tagline: "Company1 operations.",
    favicon: { path: "7/company1-favicon.png", bytes: 1024 },
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: mode === "powered",
    supportLabel: "Contact your workspace administrator",
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
    ...overrides,
  });
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

function resolvedTenant(brand: LoadedBrand) {
  return { brand, origin: "tenant" as const, fallback: null };
}

function titleOf(metadata: Awaited<ReturnType<typeof generateMetadata>>): string {
  expect(typeof metadata.title).toBe("string");
  return metadata.title as string;
}

describe("tenant layout metadata (T-204 'layout metadata', #65 category 1)", () => {
  it("titles a customer-mode workspace with its own product name, with no provider identity", async () => {
    const brand = tenantBrand("customer");
    loadTenantBrand.mockResolvedValue(resolvedTenant(brand));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const title = titleOf(await generateMetadata());
    expect(title).toBe("Company1");
    expect(title).not.toMatch(/terraoi/i);
    expect(checkProductContent(brand, "metadata", title).ok).toBe(true);
  });

  it("links the host's manifest and names the product in social metadata, with no provider identity", async () => {
    const brand = tenantBrand("customer");
    loadTenantBrand.mockResolvedValue(resolvedTenant(brand));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const metadata = await generateMetadata();
    expect(metadata.manifest).toBe("/manifest.webmanifest");
    expect(metadata.applicationName).toBe("Company1");
    // The brand's descriptor replaces the root layout's provider description, which tenant pages
    // would otherwise inherit.
    expect(metadata.description).toBe("Operational Intelligence");
    expect(metadata.openGraph).toEqual({
      siteName: "Company1",
      title: "Company1",
      description: "Operational Intelligence",
    });
    const text = JSON.stringify(metadata);
    expect(text).not.toMatch(/terraoi/i);
    expect(checkProductContent(brand, "metadata", text).ok).toBe(true);
  });

  it("gives the platform fallback its own social metadata when the brand cannot be read", async () => {
    const actual = await vi.importActual<typeof import("@/platform/branding/load-tenant-brand")>(
      "@/platform/branding/load-tenant-brand",
    );
    loadTenantBrand.mockImplementation((options: LoadBrandOptions) => actual.loadTenantBrand(options));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const metadata = await generateMetadata();
    const platform = platformBrand();
    expect(metadata.manifest).toBe("/manifest.webmanifest");
    expect(metadata.applicationName).toBe(platform.displayName);
    expect(metadata.description).toBe(platform.descriptor);
    expect(metadata.openGraph).toEqual({
      siteName: platform.displayName,
      title: platform.displayName,
      description: platform.descriptor,
    });
  });

  it("serves the tenant favicon from the versioned /brand-assets/ route", async () => {
    loadTenantBrand.mockResolvedValue(resolvedTenant(tenantBrand("customer")));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const metadata = await generateMetadata();
    expect(metadata.icons).toEqual({ icon: "/brand-assets/7/company1-favicon.png" });
  });

  it("titles a powered-mode workspace with its product name and passes the metadata check", async () => {
    const brand = tenantBrand("powered");
    loadTenantBrand.mockResolvedValue(resolvedTenant(brand));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const title = titleOf(await generateMetadata());
    expect(title).toBe("Company1");
    expect(checkProductContent(brand, "metadata", title).ok).toBe(true);
  });

  it("titles the platform brand TerraOI in terraoi mode and sets the platform icon, not a tenant's", async () => {
    const brand = platformBrand();
    loadTenantBrand.mockResolvedValue({ brand, origin: "platform", fallback: null });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: "terraoi.app" });
    const metadata = await generateMetadata();
    expect(titleOf(metadata)).toBe("TerraOI");
    expect(checkProductContent(brand, "metadata", titleOf(metadata)).ok).toBe(true);
    expect(metadata.icons).toEqual({ icon: `/brand/${brand.faviconPath}` });
  });

  it("leaves icons to the platform default when the favicon path is missing or not versioned", async () => {
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    loadTenantBrand.mockResolvedValue(resolvedTenant(tenantBrand("customer", { favicon: undefined })));
    expect((await generateMetadata()).icons).toBeUndefined();

    loadTenantBrand.mockResolvedValue(
      resolvedTenant(tenantBrand("customer", { favicon: { path: "assets/company1-favicon.png", bytes: 1024 } })),
    );
    expect((await generateMetadata()).icons).toBeUndefined();
  });

  it("falls closed to platform metadata when the Worker bindings are missing", async () => {
    const actual = await vi.importActual<typeof import("@/platform/branding/load-tenant-brand")>(
      "@/platform/branding/load-tenant-brand",
    );
    loadTenantBrand.mockImplementation((options: LoadBrandOptions) => actual.loadTenantBrand(options));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const metadata = await generateMetadata();
    expect(titleOf(metadata)).toBe(platformBrand().displayName);
    expect(metadata.icons).toEqual({ icon: `/brand/${platformBrand().faviconPath}` });
  });

  it("selects the brand by the proxy-stamped host only, never a client host header or a query", async () => {
    loadTenantBrand.mockResolvedValue(resolvedTenant(tenantBrand("customer")));
    requestHeaders = new Headers({
      [ROUTED_HOST_HEADER]: TENANT_HOST,
      host: "company2.terraoi.app",
      "x-forwarded-host": "company2.terraoi.app",
    });
    // generateMetadata takes no parameters, so these props are ignored by construction; this only
    // documents that a query cannot reach it. The host and x-forwarded-host headers are the real check.
    const callWithProps = generateMetadata as (props?: unknown) => ReturnType<typeof generateMetadata>;
    const metadata = await callWithProps({
      searchParams: Promise.resolve({ brand: "terraoi", host: "company2.terraoi.app" }),
    });
    expect(loadTenantBrand).toHaveBeenCalledTimes(1);
    expect(loadTenantBrand).toHaveBeenCalledWith({ host: TENANT_HOST, readSource: expect.any(Function) });
    expect(titleOf(metadata)).toBe("Company1");
  });

  it("asks the loader for the empty host when the proxy stamped none", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    requestHeaders = new Headers({ host: TENANT_HOST });
    await generateMetadata();
    expect(loadTenantBrand).toHaveBeenCalledWith({ host: "", readSource: expect.any(Function) });
  });
  it.each([
    ["a comma-folded stamp", [TENANT_HOST, "evil.example"]],
    ["a path-bearing stamp", [`${TENANT_HOST}/x`]],
  ])("asks the loader for the empty host on %s, exactly as the layout does", async (_label, stamps) => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    requestHeaders = new Headers();
    for (const stamp of stamps) requestHeaders.append(ROUTED_HOST_HEADER, stamp);
    await generateMetadata();
    render(await TenantLayout({ children: <p>Shell child</p> }));
    expect(loadTenantBrand).toHaveBeenCalledTimes(2);
    const [metadataCall, layoutCall] = loadTenantBrand.mock.calls.map((call) => (call[0] as { host: string }).host);
    expect(metadataCall).toBe("");
    expect(layoutCall).toBe(metadataCall);
  });

  it("builds the brand reader from the Worker bindings, with the publishable key only", async () => {
    cloudflareEnv = {
      SUPABASE_URL: "https://brand-project.supabase.test/",
      SUPABASE_ANON_KEY: "anon-publishable-key",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key-never-sent",
    };
    const fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    await generateMetadata();
    const { readSource } = loadTenantBrand.mock.calls[0]?.[0] as LoadBrandOptions;
    if (readSource === undefined) throw new Error("generateMetadata passed no brand reader");
    await expect(readSource(TENANT_HOST)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    // PostgREST answers under `<root>/rest/v1`, not the project root (#325).
    expect(url).toBe("https://brand-project.supabase.test/rest/v1/rpc/load_public_brand");
    expect(init.headers).toMatchObject({ apikey: "anon-publishable-key", authorization: "Bearer anon-publishable-key" });
    expect(JSON.stringify(init)).not.toContain("service-role-key-never-sent");
    expect(JSON.parse(init.body as string)).toEqual({ p_host: TENANT_HOST });
  });
});
