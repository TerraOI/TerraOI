import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";

import { shellHost } from "@/app/(tenant)/layout";
import { AuthShell } from "@/components/auth/auth-shell";
import styles from "@/components/auth/sign-in.module.css";
import { BrandFact } from "@/components/brand/brand-fact";
import { brandSurfaceContract } from "@/platform/branding/brand-modes";
import { brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { loadTenantBrand, type ResolvedBrand } from "@/platform/branding/load-tenant-brand";
import { toSignInBrand } from "@/platform/branding/sign-in-brand";

/**
 * T-204 "error boundaries" (plan §5.1 line 271, §16 white-label row "errors"): an unmatched URL on
 * any host lands here, outside the (tenant) layout, so this page resolves the brand itself. It uses
 * the same F04 path as the tenant layout: the proxy-stamped host only (`shellHost`; no `Host`,
 * `X-Forwarded-Host`, query or cookie), `loadTenantBrand`, and the platform brand whenever the host
 * is unknown, unstamped or its row is refused. It never guesses a tenant.
 */

/** Same Worker bindings the tenant layout and /brand-assets use; publishable key only (#211). */
function brandEnv(): Partial<BrandSourceEnv> {
  try {
    const env = getCloudflareContext().env as Partial<BrandSourceEnv>;
    return { SUPABASE_URL: env.SUPABASE_URL, SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY };
  } catch {
    // No Cloudflare context under plain next dev or in tests: the loader falls closed to platform.
    return {};
  }
}

async function resolveBrand(): Promise<ResolvedBrand> {
  const host = shellHost(await headers());
  return loadTenantBrand({ host: host ?? "", readSource: brandSourceReader(brandEnv()) });
}

/** The tab names the host's product, as the tenant layout's title does (#65 category 1). */
export async function generateMetadata(): Promise<Metadata> {
  const { brand } = await resolveBrand();
  return { title: `Page not found | ${brandSurfaceContract(brand, "metadata").productName}` };
}

export default async function NotFound() {
  const resolved = await resolveBrand();
  const isTenant = resolved.origin === "tenant";
  return (
    <AuthShell brand={toSignInBrand(resolved.brand)}>
      <h1 className={styles.heading}>Page not found</h1>
      <p className={styles.body}>This page does not exist or is not available to you.</p>
      {/* The routing fact (#65 category 2) only for a resolved tenant: the platform fallback on an
          unknown host shows no address, as the unknown-address page does (PR #20 ruling). */}
      {isTenant ? (
        <p className={styles.body}>
          Workspace address: <BrandFact kind="routing" host={resolved.brand.host} />
        </p>
      ) : null}
      <p className={styles.body}>
        <Link href={isTenant ? "/chat" : "/"}>{isTenant ? "Back to the workspace" : "Go to the home page"}</Link>
      </p>
    </AuthShell>
  );
}
