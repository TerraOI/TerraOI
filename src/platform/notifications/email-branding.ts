import { showPoweredByFor, type BrandMode } from "@/contracts/tenant-brand";
import { brandSurfaceContract } from "@/platform/branding/brand-modes";
import { brandAssetUrl } from "@/platform/branding/brand-source";
import { platformBrandForHost } from "@/platform/branding/kit-brand";
import { LoadedBrandSchema, type LoadedBrand } from "@/platform/branding/tenant-brand";
import { parseHost, type HostClass } from "@/platform/tenancy/host";

import { brandTextIsSendable, senderDisplayNameIsSendable } from "./email";

/**
 * T-204 email slice: the validated brand plus the surface's mode become the header/footer brand
 * fields of a transactional email (plan §5.1, WHITE-LABEL.md email rules, ADR-0004 category 1-2).
 *
 * Pure: no request state, no I/O, no contract change. It reads only `LoadedBrand`, whose mode came
 * from the host-resolved organisation. It builds no From address and no reply-to: the verified sender
 * is T-105's transport configuration (#64), and `EmailMessage.senderDisplayName` takes
 * `senderDisplayName` from here.
 *
 * The caller passes the host the email is sent for: the same F01-resolved host the transport's link
 * scan holds (`email.ts`, #64). The brand must be stamped with exactly that host, and every origin in
 * the result is built from it, never from a global site URL.
 *
 * Valid: a tenant mode on a tenant host, or the kit platform brand unchanged on any host. The second
 * is what `loadTenantBrand` returns for a tenant with a missing or invalid row (the platform brand
 * stamped with the tenant host), so it is accepted as-is rather than treated as corrupt.
 *
 * Fail closed: anything else yields the reviewed platform brand, whole, on the caller's host. Fields
 * are never merged, so no tenant value can ride along into a fallback email.
 */

export const EMAIL_SURFACES = ["invite", "reset", "magicLink", "knowledge"] as const;
export type EmailSurface = (typeof EMAIL_SURFACES)[number];

/** The approved attribution wording (WHITE-LABEL.md `attribution_text`); empty in every other mode. */
export const POWERED_BY_TEXT = "Powered by TerraOI";

export interface EmailBrandFields {
  surface: EmailSurface;
  mode: BrandMode;
  /**
   * True when the platform brand stands in for a tenant brand: the supplied brand was refused, or it is
   * the branding loader's own fallback (the kit platform brand on a tenant host). False for a tenant
   * brand in use and for the platform brand on a platform host.
   */
  fallback: boolean;
  displayName: string;
  /** Display name only; the address is transport configuration. */
  senderDisplayName: string;
  /** Absolute `https://<brand host>/brand-assets/...`, or null (the platform has no logo asset yet). */
  logoUrl: string | null;
  primary: string;
  onPrimary: string;
  accent: string;
  /** `https://<brand host>`: the only origin links in this email may use. */
  origin: string;
  supportLabel: string;
  attributionText: string;
  attributionHtml: string;
}

/** The kit platform brand, unchanged apart from the host stamp: what the loader falls back to. */
function isKitPlatformBrand(brand: LoadedBrand, host: string): boolean {
  const kit: Record<string, unknown> = platformBrandForHost(host);
  const candidate: Record<string, unknown> = brand;
  const keys = Object.keys(kit);
  return keys.length === Object.keys(candidate).length && keys.every((key) => Object.is(kit[key], candidate[key]));
}

function usable(candidate: unknown, expected: { host: string; class: HostClass }): LoadedBrand | null {
  const parsed = LoadedBrandSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const brand = parsed.data;
  // A brand stamped for another host is another surface's brand, whatever else it says.
  if (brand.host !== expected.host) return null;
  // The platform identity is only ever the reviewed kit brand; a tenant mode belongs on a tenant host.
  if (brand.mode === "terraoi") return isKitPlatformBrand(brand, expected.host) ? brand : null;
  if (expected.class !== "tenant") return null;
  // Attribution is derived from the mode, never stored: a disagreeing flag means a corrupt brand.
  if (brand.showPoweredBy !== showPoweredByFor(brand.mode)) return null;
  // A sender name the transport would refuse means no email at all; the platform brand still sends.
  if (!senderDisplayNameIsSendable(brand.emailSenderName)) return null;
  // The same for the text a template puts in the subject and the body (`email-templates.ts`).
  for (const text of [brand.displayName, brand.emailSenderName, brand.supportLabel]) {
    if (!brandTextIsSendable(text, expected.host)) return null;
  }
  return brand;
}

/**
 * @param host The F01-resolved host the email is sent for. Throws if it is not a recognized host:
 *   there is then no origin an email could link to, and inventing one is the bug #64 forbids.
 */
export function emailBrandFields(candidate: unknown, surface: EmailSurface, host: string): EmailBrandFields {
  const expected = parseHost(host);
  if (!expected.ok) throw new Error(`email branding needs a recognized host (${expected.reason})`);
  const valid = usable(candidate, expected);
  const brand = valid ?? platformBrandForHost(expected.host);
  const powered = brandSurfaceContract(brand, "email").showPoweredBy;
  const logo = brandAssetUrl(brand.logoPath);
  return {
    surface,
    mode: brand.mode,
    fallback: valid === null || (brand.mode === "terraoi" && expected.class === "tenant"),
    displayName: brand.displayName,
    senderDisplayName: brand.emailSenderName,
    logoUrl: logo === null ? null : `https://${brand.host}${logo}`,
    primary: brand.primary,
    onPrimary: brand.onPrimary,
    accent: brand.accent,
    origin: `https://${brand.host}`,
    supportLabel: brand.supportLabel,
    attributionText: powered ? POWERED_BY_TEXT : "",
    attributionHtml: powered ? `<p>${POWERED_BY_TEXT}</p>` : "",
  };
}
