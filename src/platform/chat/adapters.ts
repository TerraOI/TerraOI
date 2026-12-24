import { getCloudflareContext } from "@opennextjs/cloudflare";

import { buildIdentityPorts, type IdentityEnv, type IdentityPorts } from "@/platform/identity/adapters";
import { readLiveSessionTokens, readSession, tenantFailureForTokenRejection } from "@/platform/identity/session";
import type { HostAdapterOptions } from "@/platform/tenancy/host";
import { requestHost } from "@/platform/tenancy/host";
import { pageRoutedHost, resolvePageTenantContext } from "@/platform/tenancy/page-host";
import {
  resolveTenantContext,
  SAFE_FAILURE_MESSAGE,
  type TenantFailureReason,
  type TenancyStore,
} from "@/platform/tenancy/resolve-tenant-context";
import type { TenantContext } from "@/contracts/tenant-context";
import { createExpertReleaseReaderFromSql } from "@/platform/agents/expert-release-db";
import { createRunAuditStoreFromSql, type RunAuditDbBinding } from "@/platform/audit/run-audit-sql";
import type { ConfigDbBinding } from "@/platform/gateway/health-config-db";

import type { GatewayBundle } from "./deps";
import { createChatExpertCatalog } from "./expert-catalog";
import type { ChatHttpDeps, ChatSessionRead } from "./http";
import type { ChatRunDeps } from "./run-chat";
import { createChatCorpusSearch } from "./search";
import { createChatStore } from "./store";
import { chatPostgrestBase } from "./postgrest-base";

/**
 * Production wiring for `/api/chat`: bindings in, `ChatHttpDeps` out. No decisions here — every rule
 * lives in `http.ts`, `run-chat.ts`, `store.ts` and the migration — but two absences are recorded
 * here, because a reader of the wiring has to be able to see what this deployment cannot do yet:
 *
 * 1. **No gateway bundle** (`chatGatewayBundle` returns `null`): the provider factories belong to the
 *    gateway packet and its own boundary test forbids importing them anywhere else
 *    (`provider-boundary.test.ts`), so chat cannot assemble one. The production `GatewayDeps` builder
 *    is T-116's (#178 ruling; T-117 PR-5b), and when it ships this is the one line that changes. Until
 *    then no model is called and only template text is delivered.
 * 2. **No release without CONFIG_DB**: grants come from `list_authorized_experts_v1`
 *    (`expert-catalog.ts`, T-117 PR-3a) and the definition from `load_expert_release_v1` (T-117 PR-3c).
 *    Without the `CONFIG_DB` binding the release reader is `null` and a granted turn is a 503. There is
 *    no in-code definition to fall back to.
 *
 * So a turn is served only for an expert the registry both grants and publishes to this tenant.
 * `adapters.test.ts` pins the fail-closed root (T-117 PR-1).
 */

export type ChatEnv = Pick<
  IdentityEnv,
  "SUPABASE_URL" | "SUPABASE_ANON_KEY" | "IDENTITY_SESSION_KEY" | "SESSION_TOKEN_KEY" | "SESSION_TOKEN_KEY_PREVIOUS" | "SESSION_DB"
> & {
  /** Hyperdrive to the config database, read as `toi_gateway_config` for the expert release (#297 D-3). */
  CONFIG_DB: ConfigDbBinding;
  /** Hyperdrive to the run-audit store, used when no gateway is bound (#810 E3, #831). */
  RUN_AUDIT_DB?: RunAuditDbBinding | null;
};

export { chatPostgrestBase };

/** Bindings are absent under plain `next dev` and on staging before the human steps (ADR-0002). */
export function chatEnv(): Partial<ChatEnv> {
  try {
    return getCloudflareContext().env as Partial<ChatEnv>;
  } catch {
    return {};
  }
}

/** Cloudflare's `ctx.waitUntil`, when a context exists; a plain Node test runtime has none. */
export function chatWaitUntil(): ((task: Promise<unknown>) => void) | undefined {
  try {
    const ctx = getCloudflareContext().ctx;
    return typeof ctx?.waitUntil === "function" ? (task) => ctx.waitUntil(task) : undefined;
  } catch {
    return undefined;
  }
}

export const DEV_HOST_OPTIONS: HostAdapterOptions = {
  // The same environment-bound escape hatch `platform-host.ts:35` and `host.ts:100-103` allow, and
  // only inside a development runtime: a Worker handed this by accident still routes by URL.
  ...(process.env.NODE_ENV === "development" && process.env.TERRAOI_DEV_HOST
    ? { developmentHost: process.env.TERRAOI_DEV_HOST }
    : {}),
};

/**
 * #684 (ADR-0003 §5): a chat run reads one token and still uses it to re-check and save after the model
 * work, so it starts with more than this left on it. Answer ratings share the reader and the margin.
 * Revisit it when the stage deadline rises or model stages are added.
 */
const CHAT_TOKEN_MARGIN_SECONDS = 600;

/** The identity ports the session read uses, and no others. */
export type ChatSessionPorts = Pick<
  IdentityPorts,
  "sessionStore" | "tokenCipher" | "tokenRefresher" | "now" | "findHost" | "findMembership" | "policyRevision" | "currentAccess"
>;

/**
 * The session read this surface needs: the cookie identifies a session row on **this** host, and the
 * access token that goes into every chat RPC is the one sealed inside that row. Token material never
 * leaves this closure — `runDeps` receives it once, per request, and binds it into the store.
 */
export function buildSessionReader(
  env: Partial<ChatEnv>,
  hostOptions: HostAdapterOptions = DEV_HOST_OPTIONS,
  // Test-only seam (T-117 PR-1): production passes nothing and gets the ports its bindings build, so
  // the host-source test can run without a SESSION_DB. It replaces where the ports come from, never
  // where the host comes from — that is still `request.url` below.
  ports: ChatSessionPorts = buildIdentityPorts(env),
): (request: Request) => Promise<ChatSessionRead> {
  return async (request: Request): Promise<ChatSessionRead> => {
    const host = requestHost({ url: request.url }, hostOptions);
    if (host === null) return { ok: false, reason: "missing_host" };

    const sessionStore = ports.sessionStore();
    if (sessionStore === null) return { ok: false, reason: "no_session" };

    const cookieHeader = request.headers.get("cookie");
    const now = ports.now();
    const session = await readSession({ cookieHeader, host, now, store: sessionStore });
    if (!session.ok) return { ok: false, reason: "no_session" };

    const cipher = ports.tokenCipher();
    let accessToken: string | null = null;
    if (cipher !== null) {
      const tokens = await readLiveSessionTokens({
        cookieHeader,
        host,
        now,
        store: sessionStore,
        cipher,
        provider: ports.tokenRefresher(),
        skewSeconds: CHAT_TOKEN_MARGIN_SECONDS,
      });
      // #641 rule 5: a refusal asks for a sign-in (401), a fault says temporarily unavailable (503).
      if (!tokens.ok) return { ok: false, reason: tenantFailureForTokenRejection(tokens.reason) };
      accessToken = tokens.tokens.accessToken;
    }

    const store: TenancyStore = {
      findHost: (h) => ports.findHost(h),
      findMembership: (organisationId) => {
        // Since #175 the membership read is a scoped RPC that takes only the caller's token: the row it
        // returns is `auth.uid()`'s own, so the session's user id never travels to the data API as a
        // parameter that could be chosen. No token, no read — there is no privileged path here, and an
        // unauthenticated lookup is a wiring bug rather than a fallback.
        if (accessToken === null) throw new Error("chat tenancy read requires the session access token");
        return ports.findMembership(organisationId, accessToken);
      },
      policyRevision: (organisationId) => {
        if (accessToken === null) throw new Error("chat tenancy read requires the session access token");
        return ports.policyRevision(organisationId, accessToken);
      },
      // FAQ-0022: the permitted services and projects, and the revision they were read under.
      currentAccess: (organisationId) => {
        if (accessToken === null) throw new Error("chat tenancy read requires the session access token");
        return ports.currentAccess(organisationId, accessToken);
      },
    };

    const resolution = await resolveTenantContext({ request: { url: request.url }, hostOptions, userId: session.userId, store });
    if (!resolution.ok) return { ok: false, reason: resolution.reason };
    return { ok: true, context: resolution.context, accessToken };
  };
}

export type ChatPageState =
  | { kind: "ready"; context: TenantContext; accessToken: string | null }
  | { kind: "blocked"; reason: TenantFailureReason; message: string };

/**
 * The `/chat` page's own tenancy read. ADR-0006 rule 2: a page takes its host **only** from the proxy
 * header through `pageRoutedHost`, never from `Host` or `X-Forwarded-Host`, and `resolvePageTenantContext`
 * is the same single validation path a route handler walks (§4.1 step 6). The placeholder URL is the
 * merged idiom from `page-host.ts:56-63`, so `requestHost` stays the one decision point.
 */
export async function readChatPageState(
  pageHeaders: Headers,
  env: Partial<ChatEnv> = chatEnv(),
  hostOptions: HostAdapterOptions = DEV_HOST_OPTIONS,
  // Test-only seam, as in `buildSessionReader`: production passes nothing.
  ports: ChatSessionPorts = buildIdentityPorts(env),
): Promise<ChatPageState> {
  const routedHost = pageRoutedHost(pageHeaders);
  const host = requestHost({ url: routedHost === null ? "invalid:" : `https://${routedHost}/` }, hostOptions);
  if (host === null) return { kind: "blocked", reason: "missing_host", message: SAFE_FAILURE_MESSAGE.missing_host };

  const sessionStore = ports.sessionStore();
  const cookieHeader = pageHeaders.get("cookie");

  let userId: string | null = null;
  let accessToken: string | null = null;
  if (sessionStore !== null) {
    const session = await readSession({ cookieHeader, host, now: ports.now(), store: sessionStore });
    if (session.ok) {
      userId = session.userId;
      const cipher = ports.tokenCipher();
      if (cipher !== null) {
        const tokens = await readLiveSessionTokens({ cookieHeader, host, now: ports.now(), store: sessionStore, cipher, provider: ports.tokenRefresher() });
        if (tokens.ok) accessToken = tokens.tokens.accessToken;
        // #641 rule 5: a refusal is signed out (no_session). A fault stays backend_failure below.
        else if (tenantFailureForTokenRejection(tokens.reason) === "no_session") userId = null;
      }
    }
  }

  const store: TenancyStore = {
    findHost: (h) => ports.findHost(h),
    findMembership: (organisationId) => {
      // The scoped read #175 landed: the membership is whatever the caller's own token resolves to.
      if (accessToken === null) throw new Error("chat tenancy read requires the session access token");
      return ports.findMembership(organisationId, accessToken);
    },
    policyRevision: (organisationId) => {
      if (accessToken === null) throw new Error("chat tenancy read requires the session access token");
      return ports.policyRevision(organisationId, accessToken);
    },
    // FAQ-0022: the page's context carries the same access read a chat turn gets, so the expert
    // picker (T-117 PR-8) can make the `permittedServiceKeys` check. A failed read blocks the page.
    currentAccess: (organisationId) => {
      if (accessToken === null) throw new Error("chat tenancy read requires the session access token");
      return ports.currentAccess(organisationId, accessToken);
    },
  };

  const resolution = await resolvePageTenantContext({ headers: pageHeaders, userId, store, hostOptions });
  if (!resolution.ok) return { kind: "blocked", reason: resolution.reason, message: SAFE_FAILURE_MESSAGE[resolution.reason] };
  return { kind: "ready", context: resolution.context, accessToken };
}

/**
 * The gateway bundle, or `null`. Deliberately not assembled here: naming a provider factory outside
 * the gateway is what `provider-boundary.test.ts` exists to catch, and an adapter built from a request
 * would be a route around the reviewed deployment config (AGENTS.md §4.3, §6).
 */
export function chatGatewayBundle(): GatewayBundle | null {
  return null;
}

export function buildChatHttpDeps(
  env: Partial<ChatEnv>,
  options: { hostOptions?: HostAdapterOptions; waitUntil?: (task: Promise<unknown>) => void } = {},
): ChatHttpDeps {
  const session = buildSessionReader(env, options.hostOptions ?? DEV_HOST_OPTIONS);
  const gateway = chatGatewayBundle();
  const postgrestBaseUrl = chatPostgrestBase(env);
  const ports = buildIdentityPorts(env);

  return {
    session,
    catalogFor: (_context, accessToken) =>
      createChatExpertCatalog({ accessToken }, { postgrestBaseUrl, publishableKey: env.SUPABASE_ANON_KEY }),
    // One short-lived CONFIG_DB client per read; `null` without the binding, and the turn is a 503.
    loadRelease: createExpertReleaseReaderFromSql({ binding: env.CONFIG_DB ?? null }),
    ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
    runDeps: (context: TenantContext, accessToken: string | null): Omit<ChatRunDeps, "emit" | "grants" | "loadRelease"> => ({
      // `current_policy_revision_v1` opens with `set_tenant_scope`, so a suspended tenant makes it
      // throw (fail closed in `runChat`); success therefore means the tenant switch is on.
      recheck: async (ctx) => {
        if (accessToken === null) throw new Error("chat re-check requires the session access token");
        return { policyRevision: await ports.policyRevision(ctx.organisationId, accessToken), tenantOn: true };
      },
      // Per request, per context: the only user credential that can reach Postgres is this caller's own;
      // the publishable key beside it is the gateway's, not an identity (#366 ruling, FAQ-0027).
      store: createChatStore({ accessToken }, { postgrestBaseUrl, publishableKey: env.SUPABASE_ANON_KEY }),
      search: createChatCorpusSearch({ accessToken }, { postgrestBaseUrl, publishableKey: env.SUPABASE_ANON_KEY }),
      gateway,
      runAudit: createRunAuditStoreFromSql({ binding: env.RUN_AUDIT_DB ?? null }),
    }),
  };
}

/** What `src/app/api/chat/route.ts` calls; split out so the route file stays one line of wiring. */
export function chatHttpDepsForRequest(): ChatHttpDeps {
  return buildChatHttpDeps(chatEnv(), { waitUntil: chatWaitUntil() });
}
