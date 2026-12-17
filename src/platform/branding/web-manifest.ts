import { requestHost } from "@/platform/tenancy/host";

import { brandSurfaceContract } from "./brand-modes";
import { brandAssetUrl } from "./brand-source";
import { loadTenantBrand, type BrandSourceReader } from "./load-tenant-brand";
import type { LoadedBrand } from "./tenant-brand";

/**
 * `GET /manifest.webmanifest` (T-204 "manifest and icon routes"; plan §5.1 line 271, "browser
 * titles/social metadata, manifest/icon behavior"). The manifest is one more `metadata` surface: it
 * names the same product the tenant layout's `generateMetadata` titles the tab with, from the same F04
 * brand, so a customer-mode workspace is never installed or bookmarked under the provider's name.
 *
 * Two rules, the same as `serve-brand-asset.ts`:
 *
 * - **The host comes from the routed request URL only.** A route handler has a real request URL, so
 *   this follows ADR-0006 rule 3 and ADR-0004 §3: `requestHost` from `request.url`, never the proxy
 *   stamp pages read, and never `Host` or `X-Forwarded-Host` (client-supplied on Workers, plan §4.1
 *   step 1). There is no brand selector of any other kind (plan §5.1 line 261).
 * - **Every failure is the platform manifest.** An unrecognized host, a missing, refused or unreadable
 *   brand row all resolve through `loadTenantBrand` to the reviewed platform brand, so the answer is
 *   always a valid manifest and never another tenant's.
 *
 * Icons come only from a versioned `/brand-assets/` URL (FAQ-0008). FAQ-0008's build-time copy of
 * the platform kit into `public/brand/v<kit version>/` now exists (`scripts/copy-brand-kit.mjs`),
 * but `platformBrand()` does not point at it yet (the #118 follow-up), so the platform manifest
 * still carries no icons.
 */

export const WEB_MANIFEST_CONTENT_TYPE = "application/manifest+json";

/**
 * The brand behind one host changes when its configuration does, and the manifest URL carries no
 * version, so a cached copy would keep an old name or color with nothing to invalidate it.
 */
export const WEB_MANIFEST_CACHE_CONTROL = "no-store";

export type WebManifestIcon = { src: string; type: string; sizes?: string };

export type WebManifest = {
  name: string;
  short_name: string;
  description: string;
  start_url: string;
  scope: string;
  theme_color: string;
  background_color: string;
  icons?: WebManifestIcon[];
};

const ICON_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
};

function manifestIcon(versionedPath: string | null): WebManifestIcon | null {
  const src = brandAssetUrl(versionedPath);
  if (src === null) return null;
  const extension = src.slice(src.lastIndexOf(".") + 1);
  const type = ICON_TYPE_BY_EXTENSION[extension];
  if (type === undefined) return null;
  // A vector icon scales to every size; a raster's pixel size is not part of the brand row, so it is
  // left for the browser to measure rather than guessed.
  return extension === "svg" ? { src, type, sizes: "any" } : { src, type };
}

/**
 * The manifest one validated brand produces. Pure: no request, no read. The favicon is the icon; the
 * logo stands in only when there is no favicon. Colors are the validated, contrast-checked
 * primary/on-primary pair. `start_url` and `scope` are relative, so they stay on the host that served
 * the manifest.
 */
export function webManifestFor(brand: LoadedBrand): WebManifest {
  const productName = brandSurfaceContract(brand, "metadata").productName;
  const icon = manifestIcon(brand.faviconPath) ?? manifestIcon(brand.logoPath);
  return {
    name: productName,
    short_name: productName,
    description: brand.descriptor,
    start_url: "/",
    scope: "/",
    theme_color: brand.primary,
    background_color: brand.onPrimary,
    ...(icon !== null ? { icons: [icon] } : {}),
  };
}

export interface WebManifestDeps {
  readSource: BrandSourceReader;
}

export async function serveWebManifest(request: Request, deps: WebManifestDeps): Promise<Response> {
  // `loadTenantBrand` never throws: an unparseable host is `unknown_host` and reads nothing.
  const resolved = await loadTenantBrand({ host: requestHost({ url: request.url }) ?? "", readSource: deps.readSource });
  return new Response(JSON.stringify(webManifestFor(resolved.brand)), {
    status: 200,
    headers: {
      "content-type": WEB_MANIFEST_CONTENT_TYPE,
      "cache-control": WEB_MANIFEST_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    },
  });
}
