import { describe, expect, it } from "vitest";

import type { BrandMode } from "@/contracts/tenant-brand";
import { BRAND_KIT_VERSION, PLATFORM_BRAND_HOST, platformBrand } from "@/platform/branding/kit-brand";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";

import { tenantEmailLink } from "./email";
import { EMAIL_SURFACES, POWERED_BY_TEXT, emailBrandFields, type EmailSurface } from "./email-branding";
import { renderEmail } from "./email-templates";

/**
 * T-204 email slice: invite, reset, magic-link and knowledge emails carry the tenant's display name,
 * colours, logo and the per-mode attribution, and a brand that is not valid yields the platform brand
 * with nothing of the tenant left in it. The verified sender address and reply-to are T-105's
 * transport configuration, not tested here.
 *
 * The caller passes the host the email is sent for (the same F01-resolved host the transport's link
 * scan uses, #64), so a fallback stays on that host's origin and never on a global site URL.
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

/** The platform logo from the build-time kit copy (#118), absolute on the host the email is for. */
function platformLogoOn(host: string): string {
  return `https://${host}/brand/v${BRAND_KIT_VERSION}/svg/terraoi-logo-color.svg`;
}

function tenantBrand(mode: "powered" | "customer"): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, source({ mode, showPoweredBy: mode === "powered" }));
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

const MODES: readonly BrandMode[] = ["terraoi", "powered", "customer"];

function brandForMode(mode: BrandMode): LoadedBrand {
  return mode === "terraoi" ? platformBrand() : tenantBrand(mode);
}

function hostForMode(mode: BrandMode): string {
  return mode === "terraoi" ? PLATFORM_BRAND_HOST : TENANT_HOST;
}

const TABLE: readonly (readonly [BrandMode, EmailSurface])[] = MODES.flatMap((mode) =>
  EMAIL_SURFACES.map((surface) => [mode, surface] as const),
);

describe("email brand fields, one row per mode per email surface", () => {
  it.each(TABLE)("%s mode, %s email", (mode, surface) => {
    const brand = brandForMode(mode);
    const fields = emailBrandFields(brand, surface, hostForMode(mode));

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
      expect(fields.logoUrl).toBe(platformLogoOn(PLATFORM_BRAND_HOST));
    } else {
      // Absolute and on the tenant's own origin, so the link scan in email.ts accepts it.
      expect(fields.logoUrl).toBe(`https://${TENANT_HOST}/brand-assets/1/company1-logo.svg`);
    }
  });

  it("customer mode puts no provider identity in any field", () => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(tenantBrand("customer"), surface, TENANT_HOST);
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

// `fallback` is true here: the brand is valid, but it is the platform brand standing in for the
// tenant's, which is what the flag reports (the loader's `ResolvedBrand.fallback` is set too).
describe("the loader's own fallback is a valid brand, on the tenant's origin", () => {
  const platform = platformBrand();

  it.each(EMAIL_SURFACES)("a tenant with no brand row, %s email", async (surface) => {
    // The real F04 output for a tenant with nothing configured: the kit platform brand stamped with
    // the tenant host. Links in this email must stay on that host, or email.ts refuses them.
    const resolved = await loadTenantBrand({ host: TENANT_HOST });
    expect(resolved.fallback?.reason).toBe("no_brand_row");

    const fields = emailBrandFields(resolved.brand, surface, TENANT_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.mode).toBe("terraoi");
    expect(fields.origin).toBe(`https://${TENANT_HOST}`);
    // A link built by the port's own tenant-host builder sits on this origin, so email.ts accepts it.
    const link = tenantEmailLink(new URL(fields.origin).hostname, "/auth/confirm");
    expect(link?.startsWith(`${fields.origin}/`)).toBe(true);
    expect(fields.displayName).toBe(platform.displayName);
    expect(fields.senderDisplayName).toBe(platform.emailSenderName);
    expect(fields.logoUrl).toBe(platformLogoOn(TENANT_HOST));
    expect(fields.attributionText).toBe("");
    // The rendered email carries that absolute URL, on the one origin its links may use.
    expect(renderEmail(surface, fields).html).toContain(`<img src="${platformLogoOn(TENANT_HOST)}"`);
  });

  it("a tenant whose stored brand is invalid gets the same platform brand on its own origin", async () => {
    const resolved = await loadTenantBrand({ host: TENANT_HOST, readSource: () => ({ mode: "customer" }) });
    expect(resolved.fallback?.reason).toBe("invalid_brand");
    const fields = emailBrandFields(resolved.brand, "invite", TENANT_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.origin).toBe(`https://${TENANT_HOST}`);
  });

  it("terraoi mode on a tenant host is the platform brand on the tenant origin", () => {
    const fields = emailBrandFields({ ...platform, host: TENANT_HOST }, "magicLink", TENANT_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.mode).toBe("terraoi");
    expect(fields.origin).toBe(`https://${TENANT_HOST}`);
  });
});

describe("fail closed: an invalid brand yields the platform brand, whole, on the caller's origin", () => {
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
    ["another tenant's host", { ...good, host: "company2.terraoi.app" }],
    // The exact value the pre-fix builder fell back to for every tenant email (Round 2 B1).
    ["the platform brand on the platform host", platform],
    ["a mode that is not a mode", { ...good, mode: "enterprise" }],
    ["powered mode with attribution off", { ...good, mode: "powered", showPoweredBy: false }],
    ["customer mode with attribution on", { ...good, showPoweredBy: true }],
    ["terraoi mode carrying tenant text", { ...platform, host: TENANT_HOST, displayName: "Company1" }],
    ["terraoi mode carrying tenant colours", { ...platform, host: TENANT_HOST, primary: "#183B66" }],
    ["a sender name the transport refuses", { ...good, emailSenderName: "Company1 <x@evil.example>" }],
    ["a sender name with header punctuation", { ...good, emailSenderName: "Company1: Support" }],
    // Text the port would refuse once rendered: `displayName` is in the subject and the body,
    // `supportLabel` and the sender name are in the body, and the body's links must be the tenant's.
    ["a support label with a link off the tenant host", { ...good, supportLabel: "Need help? https://support.acme.example" }],
    ["a support label with a protocol-relative link", { ...good, supportLabel: "Need help? //support.acme.example" }],
    ["a support label with a control character", { ...good, supportLabel: "Contact\u0007your administrator" }],
    ["a display name with a tab", { ...good, displayName: "Acme\tOperations" }],
    ["a display name with a line break", { ...good, displayName: "Acme\nOperations" }],
    ["a display name with a link off the tenant host", { ...good, displayName: "Acme http://acme.example" }],
    ["a sender name with a protocol-relative link", { ...good, emailSenderName: "Acme //acme.example" }],
  ];

  it.each(BAD)("%s", (_name, candidate) => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(candidate, surface, TENANT_HOST);
      expect(fields.fallback).toBe(true);
      expect(fields.mode).toBe("terraoi");
      expect(fields.displayName).toBe(platform.displayName);
      expect(fields.senderDisplayName).toBe(platform.emailSenderName);
      // The fallback stays on the host the email is sent for: never a global site URL (#64).
      expect(fields.origin).toBe(`https://${TENANT_HOST}`);
      expect(fields.logoUrl).toBe(platformLogoOn(TENANT_HOST));
      expect(fields.attributionText).toBe("");
      expect(fields.attributionHtml).toBe("");
      // Nothing of the tenant's configuration rides along; the origin is a routing fact, not scanned,
      // and neither is that same origin at the front of the logo URL.
      const logoPath = fields.logoUrl?.replace(`https://${TENANT_HOST}/`, "/");
      const serialized = JSON.stringify({ ...fields, origin: undefined, logoUrl: logoPath });
      expect(serialized).not.toMatch(/company1/i);
      expect(serialized).not.toContain("#183B66");
    }
  });

  it("a link on the tenant's own host in the support label is still the tenant's brand", () => {
    const fields = emailBrandFields({ ...good, supportLabel: `Help: https://${TENANT_HOST}/help` }, "invite", TENANT_HOST);
    expect(fields.fallback).toBe(false);
    expect(fields.supportLabel).toBe(`Help: https://${TENANT_HOST}/help`);
  });

  it("a tenant brand handed to a platform-host email falls back on the platform origin", () => {
    const fields = emailBrandFields(good, "reset", PLATFORM_BRAND_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.origin).toBe(`https://${PLATFORM_BRAND_HOST}`);
    expect(JSON.stringify(fields)).not.toMatch(/company1/i);
  });

  // The brand is stamped with exactly the host the email is for, so only the host class can refuse it:
  // a tenant mode belongs on a tenant host, never on TerraOI's own or the admin surface.
  it.each([
    ["customer", "the platform host", PLATFORM_BRAND_HOST],
    ["powered", "the staging host", "staging.terraoi.app"],
    ["customer", "the admin host", "admin.terraoi.app"],
  ] as const)("%s mode stamped with %s, for an email on that host, falls back", (mode, _name, host) => {
    const candidate = { ...tenantBrand(mode), host };
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(candidate, surface, host);
      expect(fields.fallback).toBe(true);
      expect(fields.mode).toBe("terraoi");
      expect(fields.displayName).toBe(platform.displayName);
      expect(fields.senderDisplayName).toBe(platform.emailSenderName);
      expect(fields.origin).toBe(`https://${host}`);
      expect(fields.logoUrl).toBe(platformLogoOn(host));
      expect(fields.attributionText).toBe("");
      expect(JSON.stringify(fields)).not.toMatch(/company1/i);
      expect(JSON.stringify(fields)).not.toContain("#183B66");
    }
  });

  it("platform mode never carries tenant fields, even when handed a logo path", () => {
    const fields = emailBrandFields({ ...platform, logoPath: "1/logo.svg" }, "invite", PLATFORM_BRAND_HOST);
    // A platform brand with a logo is still the platform's own: the URL is on the platform origin.
    expect(fields.origin).toBe("https://terraoi.app");
    expect(fields.logoUrl === null || fields.logoUrl.startsWith("https://terraoi.app/")).toBe(true);
    expect(JSON.stringify(fields)).not.toMatch(/company1/i);
  });

  it.each([
    ["an empty host", ""],
    ["a workers.dev alias", "company1.example.workers.dev"],
    ["an IP literal", "127.0.0.1"],
    ["a host with a path", "company1.terraoi.app/evil"],
  ])("refuses to build an email for %s rather than invent an origin", (_name, host) => {
    expect(() => emailBrandFields(good, "invite", host)).toThrow(/host/);
  });
});
