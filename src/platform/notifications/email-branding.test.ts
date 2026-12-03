import { describe, expect, it } from "vitest";

import type { BrandMode } from "@/contracts/tenant-brand";
import { platformBrand } from "@/platform/branding/kit-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";

import { EMAIL_SURFACES, POWERED_BY_TEXT, emailBrandFields, type EmailSurface } from "./email-branding";

/**
 * T-204 email slice: invite, reset, magic-link and knowledge emails carry the tenant's display name,
 * colours, logo and the per-mode attribution, and a brand that is not valid yields the platform brand
 * with nothing of the tenant left in it. The verified sender address and reply-to are T-105's
 * transport configuration, not tested here.
 */

function source(overrides: Partial<BrandSource> = {}): BrandSource {
  return {
    mode: "customer",
    displayName: "Company1",
    descriptor: "Operational Intelligence",
    tagline: "Company1 operations.",
    logo: { path: "1/company1-logo.svg", bytes: 4096 },
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: false,
    supportLabel: "Contact your workspace administrator",
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
    ...overrides,
  };
}

const TENANT_HOST = "company1.terraoi.app";

function tenantBrand(mode: "powered" | "customer"): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, source({ mode, showPoweredBy: mode === "powered" }));
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

const MODES: readonly BrandMode[] = ["terraoi", "powered", "customer"];

function brandForMode(mode: BrandMode): LoadedBrand {
  return mode === "terraoi" ? platformBrand() : tenantBrand(mode);
}

const TABLE: readonly (readonly [BrandMode, EmailSurface])[] = MODES.flatMap((mode) =>
  EMAIL_SURFACES.map((surface) => [mode, surface] as const),
);

describe("email brand fields, one row per mode per email surface", () => {
  it.each(TABLE)("%s mode, %s email", (mode, surface) => {
    const brand = brandForMode(mode);
    const fields = emailBrandFields(brand, surface);

    expect(fields.fallback).toBe(false);
    expect(fields.surface).toBe(surface);
    expect(fields.mode).toBe(mode);
    expect(fields.displayName).toBe(brand.displayName);
    expect(fields.senderDisplayName).toBe(brand.emailSenderName);
    expect(fields.primary).toBe(brand.primary);
    expect(fields.onPrimary).toBe(brand.onPrimary);
    expect(fields.accent).toBe(brand.accent);
    expect(fields.origin).toBe(`https://${brand.host}`);

    if (mode === "powered") {
      expect(fields.attributionText).toBe(POWERED_BY_TEXT);
      expect(fields.attributionHtml).toContain(POWERED_BY_TEXT);
    } else {
      expect(fields.attributionText).toBe("");
      expect(fields.attributionHtml).toBe("");
    }

    if (mode === "terraoi") {
      expect(fields.logoUrl).toBeNull();
    } else {
      // Absolute and on the tenant's own origin, so the link scan in email.ts accepts it.
      expect(fields.logoUrl).toBe(`https://${TENANT_HOST}/brand-assets/1/company1-logo.svg`);
    }
  });

  it("customer mode puts no provider identity in any field", () => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(tenantBrand("customer"), surface);
      const strings = [
        fields.displayName,
        fields.senderDisplayName,
        fields.supportLabel,
        fields.attributionText,
        fields.attributionHtml,
      ];
      // The origin and the logo URL on it are routing facts (ADR-0004 category 2): not scanned.
      for (const value of strings) expect(value, surface).not.toMatch(/terraoi/i);
    }
  });
});

describe("fail closed: an invalid brand yields the platform brand, whole", () => {
  const good = tenantBrand("customer");
  const platform = platformBrand();

  const BAD: readonly (readonly [string, unknown])[] = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "company1"],
    ["an empty object", {}],
    ["a missing display name", { ...good, displayName: undefined }],
    ["an invalid colour", { ...good, primary: "red" }],
    ["an unknown extra key", { ...good, replyTo: "x@evil.example" }],
    ["customer mode on the platform host", { ...good, host: "terraoi.app" }],
    ["a workers.dev alias host", { ...good, host: "company1.example.workers.dev" }],
    ["a mode that is not a mode", { ...good, mode: "enterprise" }],
    ["powered mode with attribution off", { ...good, mode: "powered", showPoweredBy: false }],
    ["customer mode with attribution on", { ...good, showPoweredBy: true }],
    ["terraoi mode on a tenant host", { ...platform, host: TENANT_HOST }],
  ];

  it.each(BAD)("%s", (_name, candidate) => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(candidate, surface);
      expect(fields.fallback).toBe(true);
      expect(fields.mode).toBe("terraoi");
      expect(fields.displayName).toBe(platform.displayName);
      expect(fields.senderDisplayName).toBe(platform.emailSenderName);
      expect(fields.origin).toBe(`https://${platform.host}`);
      expect(fields.logoUrl).toBeNull();
      expect(fields.attributionText).toBe("");
      expect(fields.attributionHtml).toBe("");
      const serialized = JSON.stringify(fields);
      expect(serialized).not.toContain("Company1");
      expect(serialized).not.toContain("company1");
      expect(serialized).not.toContain("#183B66");
    }
  });

  it("platform mode never carries tenant fields, even when handed a logo path", () => {
    const fields = emailBrandFields({ ...platform, logoPath: "1/logo.svg" }, "invite");
    // A platform brand with a logo is still the platform's own: the URL is on the platform origin.
    expect(fields.origin).toBe("https://terraoi.app");
    expect(fields.logoUrl === null || fields.logoUrl.startsWith("https://terraoi.app/")).toBe(true);
    expect(JSON.stringify(fields)).not.toMatch(/company1/i);
  });
});
