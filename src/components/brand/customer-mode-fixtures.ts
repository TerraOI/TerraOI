import { company1Customer } from "@/components/auth/fixtures";
import { parseTenantBrand, type LoadedBrand } from "@/platform/branding/tenant-brand";

/**
 * Test-only: the shared customer-mode brand for `scanCustomerModePage` tests (#65, ADR-0004 §7).
 * Imported by `*.test.tsx` files, never by app code. It lives here rather than in
 * `@/components/auth/fixtures` because the /dev/sign-in page imports that file, and test-only code
 * stays out of a module app code loads.
 */

/** The address the synthetic Company1 workspace is served on. */
export const CUSTOMER_HOST = "company1.terraoi.app";

/** The validated customer-mode brand the scan reads its mode and host from (synthetic Company1). */
export function customerLoaded(): LoadedBrand {
  const parsed = parseTenantBrand(CUSTOMER_HOST, {
    mode: "customer",
    displayName: company1Customer.name,
    descriptor: "Operational Intelligence",
    tagline: company1Customer.tagline,
    primary: company1Customer.primary,
    onPrimary: company1Customer.onPrimary,
    accent: company1Customer.accent,
    showPoweredBy: false,
    supportLabel: company1Customer.supportLabel,
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
  });
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}
