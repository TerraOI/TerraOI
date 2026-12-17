import { BRAND_FACT_MARKERS } from "@/contracts/tenant-brand";
import { checkProductContent, type BrandSurface } from "@/platform/branding/brand-modes";
import type { LoadedBrand } from "@/platform/branding/tenant-brand";

/**
 * The page-level check #65 and ADR-0004 §7 ("Test rule") prescribe, as one function so every
 * customer-mode surface test runs the same check:
 *
 * 1. Remove the marked `data-brand-fact` islands, then scan the remaining HTML for provider identity
 *    with `checkProductContent` (strict `/terraoi/i` outside the islands).
 * 2. Assert that exactly one routing island exists and that its text is the brand's host, so a page
 *    cannot pass by hiding the address the user is on.
 *
 * Either half alone can be satisfied by a mistake; a page passes only when both hold. The rendered
 * DOM is not changed: the islands are removed from a clone.
 *
 * Test-only: imported by `*.test.tsx` files, never by app code. Its shared customer-mode brand lives
 * in `customer-mode-fixtures.ts`.
 */

export type CustomerModeScan = { ok: boolean; reasons: string[] };

export const SCAN_REASONS = {
  identity: "identity outside the islands",
  noRouting: "no routing island showing the host",
  wrongHost: "routing island does not show the host",
  manyRouting: "more than one routing island",
} as const;

export function scanCustomerModePage(brand: LoadedBrand, surface: BrandSurface, page: Element): CustomerModeScan {
  const reasons: string[] = [];
  // Routing islands are read before anything is removed: stripping first would make every page look
  // like it hides the host, and the failure would be about this helper rather than about the page.
  const routing = [...page.querySelectorAll(`[data-brand-fact="${BRAND_FACT_MARKERS.routing}"]`)];

  const stripped = page.cloneNode(true) as Element;
  for (const island of [...stripped.querySelectorAll("[data-brand-fact]")]) island.remove();
  if (!checkProductContent(brand, surface, stripped.innerHTML).ok) reasons.push(SCAN_REASONS.identity);

  if (routing.length === 0) reasons.push(SCAN_REASONS.noRouting);
  else if (routing.length > 1) reasons.push(SCAN_REASONS.manyRouting);
  else if (routing[0]?.textContent !== brand.host) reasons.push(SCAN_REASONS.wrongHost);

  return { ok: reasons.length === 0, reasons };
}
