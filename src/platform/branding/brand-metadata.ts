import type { Metadata } from "next";

import { brandSurfaceContract } from "./brand-modes";
import { brandAssetUrl } from "./brand-source";
import type { LoadedBrand } from "./tenant-brand";

/**
 * T-204 "layout metadata" (#65 category 1, plan §5.1): the document metadata for a page that has
 * resolved its brand from the host (F04). One builder for the (tenant) layout and the root not-found,
 * which sits outside that layout (#473), so both carry the same surface and neither inherits the root
 * layout's provider description.
 *
 * - `title` and `applicationName` name the brand's product, never the provider in customer mode; a
 *   page title, when given, is prefixed as `<page> | <product>`.
 * - `description` and the Open Graph description are the brand's descriptor.
 * - `manifest` is `/manifest.webmanifest`, which resolves the same brand for the host in its own URL.
 * - The favicon is only a versioned `/brand-assets/` URL (FAQ-0008); otherwise `icons` is left out,
 *   so the platform default applies.
 */
export function brandMetadata(brand: LoadedBrand, options: { pageTitle?: string } = {}): Metadata {
  const productName = brandSurfaceContract(brand, "metadata").productName;
  const favicon = brandAssetUrl(brand.faviconPath);
  const description = brand.descriptor;
  return {
    title: options.pageTitle === undefined ? productName : `${options.pageTitle} | ${productName}`,
    applicationName: productName,
    description,
    manifest: "/manifest.webmanifest",
    openGraph: { siteName: productName, title: productName, description },
    ...(favicon !== null ? { icons: { icon: favicon } } : {}),
  };
}
