import { showPoweredByFor, type BrandMode } from "@/contracts/tenant-brand";
import { brandSurfaceContract } from "@/platform/branding/brand-modes";
import { brandAssetUrl } from "@/platform/branding/brand-source";
import { PLATFORM_BRAND_HOST, platformBrandForHost } from "@/platform/branding/kit-brand";
import { LoadedBrandSchema, type LoadedBrand } from "@/platform/branding/tenant-brand";
import { parseHost } from "@/platform/tenancy/host";

/**
 * T-204 email slice: the validated brand plus the surface's mode become the header/footer brand
 * fields of a transactional email (plan §5.1, WHITE-LABEL.md email rules, ADR-0004 category 1-2).
 *
 * Pure: no request state, no I/O, no contract change. It reads only `LoadedBrand`, whose mode came
 * from the host-resolved organisation. It builds no From address and no reply-to: the verified sender
 * is T-105's transport configuration (#64), and `EmailMessage.senderDisplayName` takes
 * `senderDisplayName` from here.
 *
 * Fail closed: anything that does not parse as a `LoadedBrand` on a host that agrees with its mode
 * yields the reviewed platform brand, whole. Fields are never merged, so no tenant value can ride
 * along into a fallback email.
 */

export const EMAIL_SURFACES = ["invite", "reset", "magicLink", "knowledge"] as const;
export type EmailSurface = (typeof EMAIL_SURFACES)[number];

/** The approved attribution wording (WHITE-LABEL.md `attribution_text`); empty in every other mode. */
export const POWERED_BY_TEXT = "Powered by TerraOI";

export interface EmailBrandFields {
  surface: EmailSurface;
  mode: BrandMode;
  /** True when the supplied brand was refused and the platform brand is in use. */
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

function usable(candidate: unknown): LoadedBrand | null {
  const parsed = LoadedBrandSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const brand = parsed.data;
  const host = parseHost(brand.host);
  if (!host.ok) return null;
  // A tenant mode belongs on a tenant host, and the platform identity on a platform host.
  if (brand.mode === "terraoi" ? host.class !== "platform" : host.class !== "tenant") return null;
  // Attribution is derived from the mode, never stored: a disagreeing flag means a corrupt brand.
  if (brand.showPoweredBy !== showPoweredByFor(brand.mode)) return null;
  return brand;
}

export function emailBrandFields(candidate: unknown, surface: EmailSurface): EmailBrandFields {
  const valid = usable(candidate);
  const brand = valid ?? platformBrandForHost(PLATFORM_BRAND_HOST);
  const powered = brandSurfaceContract(brand, "email").showPoweredBy;
  const logo = brandAssetUrl(brand.logoPath);
  return {
    surface,
    mode: brand.mode,
    fallback: valid === null,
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
