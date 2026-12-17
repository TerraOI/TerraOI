// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));

const loadTenantBrand = vi.fn();
vi.mock("@/platform/branding/load-tenant-brand", () => ({
  loadTenantBrand: (...args: unknown[]) => loadTenantBrand(...args),
}));

import { scanCustomerModePage } from "@/components/brand/customer-mode-scan";
import { checkProductContent } from "@/platform/branding/brand-modes";
import { platformBrand, platformBrandForHost } from "@/platform/branding/kit-brand";
import type { LoadBrandOptions } from "@/platform/branding/load-tenant-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";
import NotFound, { generateMetadata } from "./not-found";

/**
 * T-204 "error boundaries" (plan §5.1 line 271): an unmatched URL lands on the root not-found,
 * outside the (tenant) layout, so this page resolves the brand itself from the proxy-stamped host
 * (F04), falls closed to the platform brand, and never guesses a tenant.
 */

const TENANT_HOST = "company1.terraoi.app";

function tenantBrand(mode: "powered" | "customer", overrides: Partial<BrandSource> = {}): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, {
    mode,
    displayName: "Company1",
    descriptor: "Operational Intelligence",
    tagline: "Company1 operations.",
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

const tenant = (brand: LoadedBrand) => ({ brand, origin: "tenant" as const, fallback: null });

async function renderFor(headers: Record<string, string>) {
  requestHeaders = new Headers(headers);
  return render(await NotFound());
}

const routingIslands = () => [...document.querySelectorAll('[data-brand-fact="routing"]')];

afterEach(() => {
  cleanup();
  requestHeaders = new Headers();
  loadTenantBrand.mockReset();
});

describe("root not-found brand resolution", () => {
  it("loads the brand for the proxy-stamped host only, ignoring client host headers", async () => {
    loadTenantBrand.mockResolvedValue(tenant(tenantBrand("customer")));
    await renderFor({
      [ROUTED_HOST_HEADER]: TENANT_HOST,
      host: "company2.terraoi.app",
      "x-forwarded-host": "company2.terraoi.app",
    });
    expect(loadTenantBrand).toHaveBeenCalledWith({ host: TENANT_HOST, readSource: expect.any(Function) });
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();
    expect(document.body.textContent).toContain("Company1");
    expect(document.body.textContent).not.toContain("company2");
  });

  it("asks for the empty host when the proxy stamped none, and shows platform branding", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrandForHost(""), origin: "platform", fallback: null });
    await renderFor({ host: TENANT_HOST });
    expect(loadTenantBrand).toHaveBeenCalledWith({ host: "", readSource: expect.any(Function) });
    expect(document.body.textContent).toContain(platformBrand().displayName);
    expect(document.body.textContent).not.toContain("Company1");
    expect(routingIslands()).toHaveLength(0);
  });

  it("falls closed to the platform brand when the Worker bindings are missing", async () => {
    const actual = await vi.importActual<typeof import("@/platform/branding/load-tenant-brand")>(
      "@/platform/branding/load-tenant-brand",
    );
    loadTenantBrand.mockImplementation((options: LoadBrandOptions) => actual.loadTenantBrand(options));
    await renderFor({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();
    expect(document.body.textContent).toContain(platformBrand().displayName);
    expect(routingIslands()).toHaveLength(0);
  });
});

describe("root not-found brand modes", () => {
  it("customer mode: no provider identity outside the islands, and the host as the one routing island", async () => {
    const brand = tenantBrand("customer");
    loadTenantBrand.mockResolvedValue(tenant(brand));
    const { container } = await renderFor({ [ROUTED_HOST_HEADER]: TENANT_HOST });

    // The page-level check every customer-mode surface runs (#65, ADR-0004 §7): no provider identity
    // outside the islands, and exactly one routing island showing the host.
    expect(scanCustomerModePage(brand, "shell", container)).toEqual({ ok: true, reasons: [] });
    expect(routingIslands().map((island) => island.textContent)).toEqual([TENANT_HOST]);
  });

  it("customer mode titles the page with the tenant's product name, never the provider", async () => {
    const brand = tenantBrand("customer");
    loadTenantBrand.mockResolvedValue(tenant(brand));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const { title } = await generateMetadata();
    expect(title).toBe("Page not found | Company1");
    expect(checkProductContent(brand, "metadata", String(title)).ok).toBe(true);
  });

  it("carries the tenant's descriptor, manifest, favicon and social metadata like the (tenant) layout (#473)", async () => {
    const brand = tenantBrand("customer", {
      descriptor: "Company1 field intelligence",
      favicon: { path: "7/company1-favicon.png", bytes: 1024 },
    });
    loadTenantBrand.mockResolvedValue(tenant(brand));
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    const metadata = await generateMetadata();
    expect(metadata.description).toBe("Company1 field intelligence");
    expect(metadata.applicationName).toBe("Company1");
    expect(metadata.manifest).toBe("/manifest.webmanifest");
    expect(metadata.icons).toEqual({ icon: "/brand-assets/7/company1-favicon.png" });
    expect(metadata.openGraph).toEqual({
      siteName: "Company1",
      title: "Company1",
      description: "Company1 field intelligence",
    });
    const text = JSON.stringify(metadata);
    expect(text).not.toMatch(/terraoi/i);
    expect(checkProductContent(brand, "metadata", text).ok).toBe(true);
  });

  it("gives the platform fallback its own descriptor and manifest, not the root layout's", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrandForHost(""), origin: "platform", fallback: null });
    requestHeaders = new Headers();
    const metadata = await generateMetadata();
    const platform = platformBrand();
    expect(metadata.title).toBe(`Page not found | ${platform.displayName}`);
    expect(metadata.description).toBe(platform.descriptor);
    expect(metadata.manifest).toBe("/manifest.webmanifest");
  });

  it("powered mode shows the attribution line", async () => {
    loadTenantBrand.mockResolvedValue(tenant(tenantBrand("powered")));
    await renderFor({ [ROUTED_HOST_HEADER]: TENANT_HOST });
    expect(screen.getByText("Powered by TerraOI")).toBeTruthy();
  });

  it("terraoi mode on the platform host shows platform branding and title", async () => {
    loadTenantBrand.mockResolvedValue({ brand: platformBrand(), origin: "platform", fallback: null });
    await renderFor({ [ROUTED_HOST_HEADER]: "terraoi.app" });
    expect(document.body.textContent).toContain(platformBrand().displayName);
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: "terraoi.app" });
    expect((await generateMetadata()).title).toBe(`Page not found | ${platformBrand().displayName}`);
  });
});
