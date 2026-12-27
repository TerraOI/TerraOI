import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactElement } from "react";

import { CheckEmailPage } from "@/components/auth/check-email-page";
import { NoAccessPage } from "@/components/auth/no-access-page";
import { SignInPage } from "@/components/auth/sign-in-page";
import { UnknownAddressPage } from "@/components/auth/unknown-address-page";
import type { SignInStatus } from "@/components/auth/types";
import { brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { toSignInBrand } from "@/platform/branding/sign-in-brand";
import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { buildLoginView, type LoginView } from "@/platform/identity/login-view";
import type { SigninOutcome } from "@/platform/identity/outcomes";
import { signOutToken } from "@/platform/identity/sign-out";
import { pageRoutedHost } from "@/platform/tenancy/page-host";

export const dynamic = "force-dynamic";

const MAGIC_LINK_PATH = "/auth/magic-link";
const PASSWORD_PATH = "/auth/password";
const PASSWORD_RESET_PATH = "/auth/password-reset";
const ENTRA_PATH = "/auth/entra";

/** Bindings are absent under plain `next dev` and on staging before the T-004 human steps. */
function identityEnv(): Partial<IdentityEnv> {
  try {
    return getCloudflareContext().env as Partial<IdentityEnv>;
  } catch {
    return {};
  }
}

/** Same Worker bindings the brand-assets route uses; publishable key only (brand-source.ts). */
function brandEnv(): Partial<BrandSourceEnv> {
  const env = identityEnv();
  return { SUPABASE_URL: env.SUPABASE_URL, SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY };
}

function developmentHostOption(): string | undefined {
  if (process.env.NODE_ENV !== "development") return undefined;
  return process.env.TERRAOI_DEV_HOST || "company1.terraoi.app";
}

/**
 * Same bare-host guard as `resolvePageTenantContext` / `platformHostFromHeaders`. Kept local
 * because this packet must not edit `src/platform/tenancy/` — if the proxy stamp is ever folded
 * (`a.example, b.example`), building `https://${routedHost}/…` throws inside `new Request` and
 * the page 500s instead of failing closed (ADR-0006 spike note on #172).
 */
const BARE_HOST = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

/**
 * Rebuild a Request the login gate can trust: host from the proxy-stamped header (ADR-0006),
 * cookie from the page's own headers. Scheme and path are inert for tenancy; `requestHost` reads
 * only the host.
 */
export function loginPageRequest(headerList: Headers, pathWithQuery = "/login"): Request {
  const routedHost = pageRoutedHost(headerList);
  const url =
    routedHost === null || !BARE_HOST.test(routedHost) ? "invalid:" : `https://${routedHost}${pathWithQuery}`;
  const cookie = headerList.get("cookie");
  return new Request(url, cookie === null ? undefined : { headers: { cookie } });
}

function statusFromOutcome(outcome: SigninOutcome | null, csrfToken: string | null): SignInStatus {
  if (csrfToken === null) return "unavailable";
  if (outcome === null || outcome === "not_a_member" || outcome === "link_sent") return "idle";
  return outcome;
}

async function brandForHost(host: string | null) {
  // Wire F04's real reader (T-103). Missing bindings or a refused row fall closed to platform
  // branding inside loadTenantBrand — never a blank shell, never another tenant's identity.
  const resolved = await loadTenantBrand({
    host: host ?? "",
    readSource: brandSourceReader(brandEnv()),
  });
  // The routing fact (#65 category 2) is the host the brand was resolved for, passed beside the
  // projection rather than inside it (ADR-0004 §3). No stamped host means no island, never a guess.
  const routedHost = resolved.brand.host.length > 0 ? resolved.brand.host : undefined;
  return { brand: toSignInBrand(resolved.brand), host: routedHost };
}

/** Host used for branding: the proxy stamp, or the development override under `next dev`. */
export function loginBrandHost(headerList: Headers): string | null {
  return developmentHostOption() ?? pageRoutedHost(headerList);
}

export async function renderLoginSurface(input: {
  view: LoginView;
  host: string | null;
  /** For the no-access page only: the sign-out token of the session that has no access (#551). */
  signOutCsrfToken?: string;
}): Promise<ReactElement> {
  const { view, host } = input;

  switch (view.kind) {
    case "unknown_address":
    case "tenant_not_live":
      return <UnknownAddressPage />;
    case "no_access": {
      const { brand, host: routedHost } = await brandForHost(host);
      return <NoAccessPage brand={brand} host={routedHost} csrfToken={input.signOutCsrfToken} />;
    }
    case "signed_in":
      return redirect("/");
    case "sign_in": {
      const { brand, host: routedHost } = await brandForHost(host);
      // No session reached the gate, so `?outcome=not_a_member` here is untrusted query input and is
      // not promoted to NoAccessPage. A real non-member arrives as `kind: "no_access"` above, from
      // the session plus the membership read.
      if (view.outcome === "link_sent") return <CheckEmailPage brand={brand} host={routedHost} />;
      const status = statusFromOutcome(view.outcome, view.csrfToken);
      // The one switch for every posting surface. The gate withholds the token when sign-in cannot
      // work here (no signing secret, no session store or token cipher to complete it, or a backend
      // failure the guard chain would hit again), and any method wired onto this page later must hang
      // off it too.
      const canPost = view.csrfToken !== null;
      return (
        <SignInPage
          brand={brand}
          host={routedHost}
          // Fixed list: there is no per-tenant method setting. Microsoft also needs the gate's yes, which
          // follows the tenant's Entra issuer list (#557). Reset comes with the password form (#590).
          enabledMethods={["microsoft", "magic_link", "password"]}
          status={status}
          magicLinkAction={canPost ? MAGIC_LINK_PATH : undefined}
          passwordAction={canPost ? PASSWORD_PATH : undefined}
          passwordResetAction={canPost ? PASSWORD_RESET_PATH : undefined}
          microsoftAction={canPost && view.microsoft === true ? ENTRA_PATH : undefined}
          csrfToken={canPost ? view.csrfToken ?? undefined : undefined}
        />
      );
    }
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ outcome?: string | string[] }>;
}) {
  const headerList = await headers();
  const params = await searchParams;
  const rawOutcome = params.outcome;
  const outcome = Array.isArray(rawOutcome) ? rawOutcome[0] : rawOutcome;

  const request = loginPageRequest(
    headerList,
    outcome === undefined ? "/login" : `/login?outcome=${encodeURIComponent(outcome)}`,
  );
  const hostOptions = developmentHostOption();
  const ports = buildIdentityPorts(identityEnv());
  const view = await buildLoginView({
    request,
    outcome,
    ports,
    hostOptions: hostOptions === undefined ? undefined : { developmentHost: hostOptions },
  });

  const host = loginBrandHost(headerList);
  const signOutCsrfToken =
    view.kind === "no_access"
      ? await signOutToken({ host, cookieHeader: headerList.get("cookie"), ports: () => ports })
      : undefined;
  return renderLoginSurface({ view, host, signOutCsrfToken });
}
