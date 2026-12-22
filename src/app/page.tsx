import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { UnknownAddressPage } from "@/components/auth/unknown-address-page";
import { LandingPage } from "@/components/site/landing-page";
import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { platformHostFromHeaders } from "@/platform/site/platform-host";
import type { HostAdapterOptions } from "@/platform/tenancy/host";
import { resolvePageTenantContext } from "@/platform/tenancy/page-host";
import type { TenancyStore } from "@/platform/tenancy/resolve-tenant-context";

// Cloudflare's published always-pass test key, used only under next dev when no key is set.
const DEV_TEST_SITE_KEY = "1x00000000000000000000AA";

/** The public Turnstile site key (a wrangler var, not a secret). Empty means the widget fails closed. */
function turnstileSiteKey(): string {
  let key = "";
  try {
    key = (getCloudflareContext().env as { TURNSTILE_SITE_KEY?: string }).TURNSTILE_SITE_KEY ?? "";
  } catch {
    // No Cloudflare context under plain next dev or in tests.
  }
  key ||= process.env.TURNSTILE_SITE_KEY ?? "";
  return key || (process.env.NODE_ENV === "development" ? DEV_TEST_SITE_KEY : "");
}

function identityEnv(): Partial<IdentityEnv> {
  try {
    return getCloudflareContext().env as Partial<IdentityEnv>;
  } catch {
    return {};
  }
}

/** The same environment-bound `next dev` host the chat page uses; inert in a Worker. */
const DEV_HOST_OPTIONS: HostAdapterOptions =
  process.env.NODE_ENV === "development" && process.env.TERRAOI_DEV_HOST
    ? { developmentHost: process.env.TERRAOI_DEV_HOST }
    : {};

/**
 * Host-only store: `/` resolves with no user, so the resolver stops after the registry lookup and
 * never reaches these membership reads. They refuse rather than guess if that ever changes.
 */
function hostOnlyStore(): TenancyStore {
  const ports = buildIdentityPorts(identityEnv());
  const refuse = async (): Promise<never> => {
    throw new Error("/ resolves the host only; membership is /chat's gate");
  };
  return { findHost: (host) => ports.findHost(host), findMembership: refuse, policyRevision: refuse };
}

// T-130 Task 11: terraoi.app shows the landing page.
// #530: a live tenant's `/` goes to `/chat`, the tenant workspace (plan §9.1). `/chat` keeps its own
// sign-in and membership gate, so this page reads no session. Everything else (admin, unknown,
// preview aliases, a tenant that is not active, a failed lookup) keeps the generic unknown-address
// page (plan §4.1 step 3: never a fallback tenant, never TerraOI's site on a tenant address).
export default async function Home() {
  const requestHeaders = await headers();
  if (platformHostFromHeaders(requestHeaders)) {
    return <LandingPage turnstileSiteKey={turnstileSiteKey()} />;
  }

  // The shared resolver, with no user: `no_session` is returned only for a registered, active tenant
  // host (resolve-tenant-context.ts: tenant state first, session second), so it is the "live tenant"
  // answer without a second host rule here.
  const resolution = await resolvePageTenantContext({
    headers: requestHeaders,
    userId: null,
    store: hostOnlyStore(),
    hostOptions: DEV_HOST_OPTIONS,
  });
  if (!resolution.ok && resolution.reason === "no_session") redirect("/chat");
  return <UnknownAddressPage />;
}
