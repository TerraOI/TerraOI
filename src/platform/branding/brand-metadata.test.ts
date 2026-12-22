import { describe, expect, it } from "vitest";

import { brandMetadata } from "./brand-metadata";
import { checkProductContent } from "./brand-modes";
import { platformBrand } from "./kit-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "./tenant-brand";

/**
 * #473: one metadata builder for every page that resolves a brand, so the (tenant) layout and the
 * root not-found (outside that layout) carry the same descriptor, manifest, favicon and social
 * metadata, and neither inherits the root layout's provider description.
 */

const TENANT_HOST = "company1.terraoi.app";

function tenantBrand(overrides: Partial<BrandSource> = {}): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, {
    mode: "customer",
    displayName: "Company1",
    descriptor: "Company1 field intelligence",
    tagline: "Company1 operations.",
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: false,
    supportLabel: "Contact your workspace administrator",
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
    favicon: { path: "7/company1-favicon.png", bytes: 1024 },
    ...overrides,
  });
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

describe("brandMetadata", () => {
  it("names the product and carries the brand's descriptor, manifest, favicon and social metadata", () => {
    const brand = tenantBrand();
    const metadata = brandMetadata(brand);
    expect(metadata).toEqual({
      title: "Company1",
      applicationName: "Company1",
      description: "Company1 field intelligence",
      manifest: "/manifest.webmanifest",
      openGraph: {
        siteName: "Company1",
        title: "Company1",
        description: "Company1 field intelligence",
      },
      icons: { icon: "/brand-assets/7/company1-favicon.png" },
    });
    const text = JSON.stringify(metadata);
    expect(text).not.toMatch(/terraoi/i);
    expect(checkProductContent(brand, "metadata", text).ok).toBe(true);
  });

  it("prefixes a page title to the product name in the tab, keeping the rest of the brand", () => {
    const metadata = brandMetadata(tenantBrand(), { pageTitle: "Page not found" });
    expect(metadata.title).toBe("Page not found | Company1");
    expect(metadata.applicationName).toBe("Company1");
    expect(metadata.description).toBe("Company1 field intelligence");
    expect(metadata.manifest).toBe("/manifest.webmanifest");
    expect(metadata.openGraph).toEqual({
      siteName: "Company1",
      title: "Company1",
      description: "Company1 field intelligence",
    });
    expect(metadata.icons).toEqual({ icon: "/brand-assets/7/company1-favicon.png" });
  });

  it("leaves icons to the platform default when the brand has no favicon", () => {
    expect(brandMetadata(tenantBrand({ favicon: undefined }))).not.toHaveProperty("icons");
  });

  it("gives the platform brand its own metadata", () => {
    const platform = platformBrand();
    const metadata = brandMetadata(platform);
    expect(metadata.title).toBe(platform.displayName);
    expect(metadata.applicationName).toBe(platform.displayName);
    expect(metadata.description).toBe(platform.descriptor);
    expect(metadata.manifest).toBe("/manifest.webmanifest");
    expect(metadata.icons).toEqual({ icon: `/brand/${platform.faviconPath}` });
  });
});
