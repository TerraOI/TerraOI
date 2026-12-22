import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { cache } from "react";

import { AuthShell } from "@/components/auth/auth-shell";
import styles from "@/components/auth/sign-in.module.css";
import { UnknownAddressPage } from "@/components/auth/unknown-address-page";
import { BrandFact } from "@/components/brand/brand-fact";
import { brandMetadata } from "@/platform/branding/brand-metadata";
import { brandSurfaceContract } from "@/platform/branding/brand-modes";
import { brandSourceReader } from "@/platform/branding/brand-source";
import { loadTenantBrand, type ResolvedBrand } from "@/platform/branding/load-tenant-brand";
import { toSignInBrand } from "@/platform/branding/sign-in-brand";
import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { resolvePageTenantContext } from "@/platform/tenancy/page-host";
import type { TenancyStore } from "@/platform/tenancy/resolve-tenant-context";

import { shellHost } from "../layout";

export const dynamic = "force-dynamic";

/**
 * T-204: the tenant workspace's legal page, #65's "legal footer link target" (ADR-0004 §7 category
 * 3). It is the one page where a customer-mode workspace names the provider, inside the `legal`
 * island only. It is not the terraoi.app privacy notice (`/privacy`, T-130), which tenant hosts do
 * not serve.
 *
 * DRAFT: the owner approves the disclosure sentence before a customer sees it. The note shows in
 * every build until then.
 */

function identityEnv(): Partial<IdentityEnv> {
  try {
    return getCloudflareContext().env as Partial<IdentityEnv>;
  } catch {
    return {};
  }
}

const neverSignedIn = async (): Promise<never> => {
  throw new Error("the legal page reads no membership");
};

/**
 * The brand of a live tenant host, or null for every address that is not one. The host is the proxy
 * stamp only (ADR-0006), and the registry decides whether it is a workspace, because `parseHost`
 * classes any well-formed foreign host as `tenant`. No session is read, so the page is the same
 * signed in or out. As on /login, a registry that cannot be read keeps the page: it must stay
 * readable, and it says nothing that depends on the tenant existing.
 */
const resolveTenantBrand = cache(async (): Promise<ResolvedBrand | null> => {
  const headerList = await headers();
  const env = identityEnv();
  const host = shellHost(headerList);
  const store: TenancyStore = {
    findHost: (name) => buildIdentityPorts(env).findHost(name),
    findMembership: neverSignedIn,
    policyRevision: neverSignedIn,
  };
  const resolution = await resolvePageTenantContext({
    headers: headerList,
    userId: null,
    store,
    // `requestHost` honours this under `next dev` only; elsewhere the stamp decides.
    hostOptions: { developmentHost: host ?? undefined },
  });
  const live = !resolution.ok && (resolution.reason === "no_session" || resolution.reason === "backend_failure");
  if (host === null || !live) return null;
  return loadTenantBrand({
    host,
    readSource: brandSourceReader({ SUPABASE_URL: env.SUPABASE_URL, SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY }),
  });
});

export async function generateMetadata(): Promise<Metadata> {
  const resolved = await resolveTenantBrand();
  // Not a workspace: the (tenant) layout's own metadata stands.
  return resolved === null ? {} : brandMetadata(resolved.brand, { pageTitle: "Legal information" });
}

export default async function LegalPage() {
  const resolved = await resolveTenantBrand();
  if (resolved === null) return <UnknownAddressPage />;

  const contract = brandSurfaceContract(resolved.brand, "legal");
  // A fallback brand carries the provider's own name, which is not who the content belongs to.
  const customer = resolved.origin === "tenant" ? contract.productName : "the organization that uses it";
  return (
    <AuthShell brand={toSignInBrand(resolved.brand)} host={contract.hostDisplay}>
      <h1 className={styles.heading}>Legal information</h1>
      <p className={styles.body} role="note">
        Draft: this page is awaiting owner approval and may change.
      </p>
      {contract.providerNameRequired && (
        <p className={styles.body}>
          <BrandFact kind="legal">
            {`TerraOI provides this workspace and handles its content on behalf of ${customer}.`}
          </BrandFact>
        </p>
      )}
      <p className={styles.body}>
        <Link href="/chat">Back to the workspace</Link>
      </p>
    </AuthShell>
  );
}
