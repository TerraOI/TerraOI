import { getCloudflareContext } from "@opennextjs/cloudflare";

import { brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { serveWebManifest } from "@/platform/branding/web-manifest";

/**
 * `GET /manifest.webmanifest` (T-204 "manifest and icon routes"). Thin by rule, like
 * `/brand-assets/`: the host (from `request.url` only, ADR-0006 rule 3), the fallback and the
 * manifest shape live in `src/platform/branding/web-manifest.ts`, where they are testable without a
 * framework. The tenant layout links it through `generateMetadata`'s `manifest`.
 *
 * Public by design: the proxy has no matcher and no auth gate, and the brand is public data (plan
 * §4.4), so a browser can fetch the manifest before anyone signs in.
 */
export const dynamic = "force-dynamic";

/** Same bindings the tenant layout passes the brand reader: the publishable key only (#211 / #173 N1). */
function brandEnv(): BrandSourceEnv {
  try {
    const env = getCloudflareContext().env as Partial<BrandSourceEnv>;
    return { SUPABASE_URL: env.SUPABASE_URL, SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY };
  } catch {
    // Absent under plain `next dev` and on staging before the T-004 human steps: platform manifest.
    return {};
  }
}

export async function GET(request: Request): Promise<Response> {
  return serveWebManifest(request, { readSource: brandSourceReader(brandEnv()) });
}
