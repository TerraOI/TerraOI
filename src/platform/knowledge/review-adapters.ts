import { getCloudflareContext } from "@opennextjs/cloudflare";

import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { readLiveSessionTokens, readSession, tenantFailureForTokenRejection } from "@/platform/identity/session";
import type { HostAdapterOptions } from "@/platform/tenancy/host";
import { requestHost } from "@/platform/tenancy/host";
import {
  resolveTenantContext,
  type TenancyStore,
  type TenantResolution,
} from "@/platform/tenancy/resolve-tenant-context";
import type { TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

import type { ReviewDeps } from "./review-handlers";
import { SAFE_REVIEW_MESSAGES } from "./review-handlers";
import { createReviewRpcClient } from "./review-rpc";

/**
 * Wiring seam for the review routes (FAQ-0005) — decision, publish, revoke, and reclass.
 *
 * #37(b) is closed: the session row holds the user's Supabase tokens; the review RPCs run through
 * `withTenantRpc` with that token (FAQ-0011 / ADR-0003 §7). No service-role key on this path.
 * Mirror of `submissionDepsForRequest` / `uploadDepsForRequest` (#223 / U-1).
 */

export type ReviewEnv = Pick<
  IdentityEnv,
  "SUPABASE_URL" | "IDENTITY_SESSION_KEY" | "SESSION_TOKEN_KEY" | "SESSION_TOKEN_KEY_PREVIOUS" | "SESSION_DB" | "SUPABASE_ANON_KEY"
>;

/** Narrow identity surface used by the request wire (and injectable in unit tests). */
export type ReviewIdentityPorts = Pick<
  ReturnType<typeof buildIdentityPorts>,
  "sessionStore" | "tokenCipher" | "tokenRefresher" | "now" | "findHost" | "findMembership" | "policyRevision"
>;

export function reviewEnv(): Partial<ReviewEnv> {
  try {
    return getCloudflareContext().env as Partial<ReviewEnv>;
  } catch {
    return {};
  }
}

const DEV_HOST_OPTIONS: HostAdapterOptions = {
  ...(process.env.NODE_ENV === "development" && process.env.TERRAOI_DEV_HOST
    ? { developmentHost: process.env.TERRAOI_DEV_HOST }
    : {}),
};

function postgrestConfig(supabaseUrl: string, publishableKey: string | undefined): TenantRpcConfig {
  // #366 ruling, FAQ-0027: the binding goes through as it is; `withTenantRpc` refuses an unbound key.
  return { postgrestBaseUrl: `${supabaseUrl.replace(/\/+$/, "")}/rest/v1`, publishableKey };
}

function tenancyStoreForToken(ports: ReviewIdentityPorts, accessToken: string | null): TenancyStore {
  return {
    findHost: (host) => ports.findHost(host),
    findMembership: (organisationId) => {
      if (accessToken === null) throw new Error("review tenancy read requires the session access token");
      return ports.findMembership(organisationId, accessToken);
    },
    policyRevision: (organisationId) => {
      if (accessToken === null) throw new Error("review tenancy read requires the session access token");
      return ports.policyRevision(organisationId, accessToken);
    },
  };
}

/**
 * Synchronous probe used by older call sites: returns null unless bindings exist. Prefer
 * `reviewDepsForRequest` so the token and context are opened once for the Request.
 */
export function reviewDeps(env: Partial<ReviewEnv> = reviewEnv()): ReviewDeps | null {
  const supabaseUrl = typeof env.SUPABASE_URL === "string" ? env.SUPABASE_URL.trim() : "";
  if (supabaseUrl.length === 0) return null;
  const ports = buildIdentityPorts(env);
  if (ports.sessionStore() === null || ports.tokenCipher() === null) return null;
  // Bindings exist, but a Request is required to open the session — routes must use
  // `reviewDepsForRequest`. Returning null keeps the 503 until that path is used.
  return null;
}

/**
 * One Request → `ReviewDeps` with the caller's token sealed into resolveContext / accessToken /
 * the RPC client. Returns null when deployment bindings are missing (routes answer 503).
 */
export async function reviewDepsForRequest(
  request: Request,
  env: Partial<ReviewEnv> = reviewEnv(),
  hostOptions: HostAdapterOptions = DEV_HOST_OPTIONS,
  portsOverride?: ReviewIdentityPorts | null,
): Promise<ReviewDeps | null> {
  const supabaseUrl = typeof env.SUPABASE_URL === "string" ? env.SUPABASE_URL.trim() : "";
  if (supabaseUrl.length === 0) return null;

  const ports: ReviewIdentityPorts = portsOverride ?? buildIdentityPorts(env);
  const sessionStore = ports.sessionStore();
  const cipher = ports.tokenCipher();
  if (sessionStore === null || cipher === null) return null;

  const client = createReviewRpcClient(postgrestConfig(supabaseUrl, env.SUPABASE_ANON_KEY));

  const host = requestHost({ url: request.url }, hostOptions);
  if (host === null) {
    return depsForResolution({ ok: false, reason: "unknown_host" }, client, null);
  }

  const now = ports.now();
  const cookieHeader = request.headers.get("cookie");
  const session = await readSession({ cookieHeader, host, now, store: sessionStore });
  if (!session.ok) {
    return depsForResolution({ ok: false, reason: "no_session" }, client, null);
  }

  const tokens = await readLiveSessionTokens({ cookieHeader, host, now, store: sessionStore, cipher, provider: ports.tokenRefresher() });
  if (!tokens.ok) {
    // #641 rule 5: a refusal is no_session (401), a fault is backend_failure (503).
    return depsForResolution({ ok: false, reason: tenantFailureForTokenRejection(tokens.reason) }, client, null);
  }

  const resolution = await resolveTenantContext({
    request: { url: request.url },
    hostOptions,
    userId: session.userId,
    store: tenancyStoreForToken(ports, tokens.tokens.accessToken),
  });
  if (!resolution.ok) {
    return depsForResolution(resolution, client, null);
  }

  return depsForResolution(resolution, client, tokens.tokens.accessToken);
}

function depsForResolution(
  resolution: TenantResolution,
  client: ReviewDeps["client"],
  accessToken: string | null,
): ReviewDeps {
  return {
    resolveContext: async () => resolution,
    accessToken: async () => accessToken,
    client,
  };
}

/** The publishable-key RPC configuration for the review reads (#848). */
export function reviewTextConfig(env: Partial<ReviewEnv> = reviewEnv()): TenantRpcConfig | null {
  const supabaseUrl = typeof env.SUPABASE_URL === "string" ? env.SUPABASE_URL.trim() : "";
  if (supabaseUrl.length === 0) return null;
  return postgrestConfig(supabaseUrl, env.SUPABASE_ANON_KEY);
}

export function reviewUnavailableResponse(): Response {
  return new Response(
    JSON.stringify({
      error: { code: "review_unavailable", message: SAFE_REVIEW_MESSAGES.review_unavailable },
    }),
    {
      status: 503,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );
}
