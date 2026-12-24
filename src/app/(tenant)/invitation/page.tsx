import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";

import { AuthShell } from "@/components/auth/auth-shell";
import { LegalLink } from "@/components/auth/legal-link";
import { OpenInvitation } from "@/components/auth/open-invitation";
import { brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { toSignInBrand } from "@/platform/branding/sign-in-brand";

import { loginBrandHost } from "../login/page";

export const dynamic = "force-dynamic";

function brandEnv(): Partial<BrandSourceEnv> {
  try {
    const env = getCloudflareContext().env as Partial<BrandSourceEnv>;
    return { SUPABASE_URL: env.SUPABASE_URL, SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY };
  } catch {
    return {};
  }
}

/**
 * Where an invitation email's link lands (#558). The page is the same for everyone: the token is after
 * the `#`, which the browser keeps to itself, so the server renders without knowing there is one.
 */
export default async function InvitationPage() {
  const { brand } = await loadTenantBrand({
    host: loginBrandHost(await headers()) ?? "",
    readSource: brandSourceReader(brandEnv()),
  });
  return (
    <AuthShell brand={toSignInBrand(brand)} host={brand.host.length > 0 ? brand.host : undefined}>
      <OpenInvitation />
      <LegalLink />
    </AuthShell>
  );
}
