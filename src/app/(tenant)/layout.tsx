import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { TenantFrame } from "@/components/tenant-shell/tenant-frame";
import { brandSurfaceContract } from "@/platform/branding/brand-modes";
import { brandAssetUrl, brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { toSignInBrand } from "@/platform/branding/sign-in-brand";
import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { issueCsrfToken } from "@/platform/identity/csrf";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { pageRoutedHost } from "@/platform/tenancy/page-host";

export const dynamic = "force-dynamic";

/**
 * Same bare-host guard as `resolvePageTenantContext` / login `loginPageRequest`. Kept local
 * because this packet must not edit `src/platform/tenancy/` (T-103 Owns).
 */
const BARE_HOST = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

function identityEnv(): Partial<IdentityEnv> {
  try {
    return getCloudflareContext().env as Partial<IdentityEnv>;
  } catch {
    return {};
  }
}

/** Same Worker bindings login and /brand-assets use; publishable key only (#211 / #173 N1). */
function brandEnv(): Partial<BrandSourceEnv> {
  const env = identityEnv();
  return { SUPABASE_URL: env.SUPABASE_URL, SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY };
}

/**
 * Proxy-stamped host, or the dev override under `next dev` only. A folded or otherwise non-bare
 * stamp fails closed to null (platform brand, no sign-out token) — same rule as #172's login page.
 */
export function shellHost(headerList: Headers): string | null {
  if (process.env.NODE_ENV === "development") {
    return process.env.TERRAOI_DEV_HOST || "company1.terraoi.app";
  }
  const routed = pageRoutedHost(headerList);
  if (routed === null || !BARE_HOST.test(routed)) return null;
  return routed;
}

async function signOutToken(host: string | null): Promise<string | undefined> {
  if (host === null || host.length === 0) return undefined;
  try {
    const secret = buildIdentityPorts(identityEnv()).signingSecret();
    if (!hasUsableSecret(secret)) return undefined;
    return await issueCsrfToken({ host, secret, now: Math.floor(Date.now() / 1000) });
  } catch {
    // A throw from bindings must not take down /login or any tenant page (supervisor N2).
    return undefined;
  }
}

/**
 * T-204 "layout metadata" (#65 category 1): the browser tab names the tenant's product, not the
 * provider, so a customer-mode workspace stops inheriting the root "TerraOI" title. The brand is the
 * same host-resolved F04 brand the layout renders (proxy-stamped host only; no query, cookie or client
 * header), so missing bindings or a refused row fall closed to platform metadata. The favicon is only
 * a versioned `/brand-assets/` URL (FAQ-0008); otherwise `icons` is left to the platform default.
 *
 * Social metadata and the manifest are the rest of plan §5.1's `metadata` surface: the description is
 * the brand's descriptor (so tenant pages stop inheriting the root layout's provider description), and
 * `/manifest.webmanifest` resolves the same brand for the host in its own request URL.
 */
export async function generateMetadata(): Promise<Metadata> {
  const host = shellHost(await headers());
  const resolved = await loadTenantBrand({
    host: host ?? "",
    readSource: brandSourceReader(brandEnv()),
  });
  const contract = brandSurfaceContract(resolved.brand, "metadata");
  const favicon = brandAssetUrl(resolved.brand.faviconPath);
  const description = resolved.brand.descriptor;
  return {
    title: contract.productName,
    applicationName: contract.productName,
    description,
    manifest: "/manifest.webmanifest",
    openGraph: { siteName: contract.productName, title: contract.productName, description },
    ...(favicon !== null ? { icons: { icon: favicon } } : {}),
  };
}

export default async function TenantLayout({ children }: { children: ReactNode }) {
  const headerList = await headers();
  const host = shellHost(headerList);
  // Same F04 reader as /login (#211): missing bindings / refused rows fall closed to platform.
  const resolved = await loadTenantBrand({
    host: host ?? "",
    readSource: brandSourceReader(brandEnv()),
  });
  const csrfToken = await signOutToken(host);
  // The routing fact (#65 category 2): the host the brand was resolved for, beside the projection
  // rather than inside it (ADR-0004 §3). No stamp, or one `shellHost` refuses as non-bare (folded or
  // path-bearing), shows no island. A bare stamp the host parser refuses (an IP, a nested workers.dev
  // name) falls back to platform branding (unknown_host), but the fallback keeps the request host, so
  // the island still shows the address the user is on.
  const routedHost = resolved.brand.host.length > 0 ? resolved.brand.host : undefined;
  return (
    <TenantFrame brand={toSignInBrand(resolved.brand)} host={routedHost} csrfToken={csrfToken}>
      {children}
    </TenantFrame>
  );
}
