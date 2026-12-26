import { z } from "zod";

import { isPrivilegedKey } from "@/platform/tenancy/publishable-key";
import type { AccessRecord, TenancyStore } from "@/platform/tenancy/resolve-tenant-context";

import type { MagicLinkCallbackPorts } from "./complete-magic-link";
import type { EntraStartPorts } from "./entra-linking";
import type { LoginViewPorts } from "./login-view";
import type { DisplayNamePorts } from "./display-name";
import type { PasswordResetPorts } from "./password-reset";
import type { PasswordSignInPorts } from "./password-signin";
import type { MagicLinkRequestPorts } from "./request-magic-link";
import type { SetPasswordPorts } from "./set-password";
import type { SignOutPorts } from "./sign-out";
import type { TokenRefreshProvider } from "./session";
import { createSessionStore, createUserSessionRevoker } from "./session-db";
import type { SessionStore } from "./session-store";
import { createTokenCipher, tokenKeyLabel } from "./session-store";
import type { SupabaseTokens, TokenCipher } from "./session-store";
import type { IdentityExchange } from "./signin-completion";
import { createTenancyDataApi, SIGNIN_CALL_TIMEOUT_MS } from "./tenancy-data-api";
import { bytesToBase64Url, hasUsableSecret, hmacBytes, sha256Base64Url } from "./signed-token";

/**
 * Deployment wiring for the sign-in endpoints (the `src/platform/site/adapters.ts` pattern: real
 * implementations behind the ports, every binding optional in the type, a missing one failing
 * closed). Only the **anon / publishable** key is used for Auth and host lookup, and only from a
 * server path: a service-role or admin key appears nowhere in this module (#37).
 *
 * Session rows are reached over Hyperdrive `SESSION_DB` as `toi_session_worker` (#75).
 */

export type IdentityEnv = {
  /** HMAC key for the CSRF and login-state envelopes (#30's signed token). T-004 human action. */
  IDENTITY_SESSION_KEY?: string;
  /**
   * The AES-GCM key that seals the user's Supabase tokens at rest in `toi_identity.sessions`
   * (#37: "encrypted at rest with a Worker secret"). A **second** secret on purpose: one key that
   * both signs cookies and encrypts credentials means a bug in either is a total compromise.
   * Minted with `wrangler secret put SESSION_TOKEN_KEY`; its value never enters the repo.
   */
  SESSION_TOKEN_KEY?: string;
  /**
   * The previous `SESSION_TOKEN_KEY`, kept only for the rotation window: rows sealed under the old key
   * stay readable while it is bound, and dropping this binding makes them undecryptable. Keep it bound
   * for at least 8 hours, the session lifetime (ADR-0003 §6a).
   */
  SESSION_TOKEN_KEY_PREVIOUS?: string;
  /**
   * Hyperdrive binding for `toi_identity` (#75). Login user is `IN ROLE toi_session_worker`.
   * Added under `env.staging` by the owner (T-004 §20.8); absent → sessionStore() returns null.
   */
  SESSION_DB?: { connectionString: string };
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  /** The same Durable-Object shape the pilot-intake limiter uses. #547: 5 per 60 s per email from one client. */
  IDENTITY_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** #547: the per-IP sign-in limit, checked before IDENTITY_RATE_LIMITER. */
  IDENTITY_IP_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** #547: 30 per 60 s per email across all clients, checked last. */
  IDENTITY_EMAIL_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
};

export interface IdentityPorts
  extends MagicLinkRequestPorts,
    MagicLinkCallbackPorts,
    PasswordSignInPorts,
    DisplayNamePorts,
    PasswordResetPorts,
    SetPasswordPorts,
    EntraStartPorts,
    LoginViewPorts,
    SignOutPorts {
  /**
   * T-102 D-4 (FAQ-0022): `current_access_v1` as the signed-in user. A surface that builds a
   * `TenancyStore` binds it as `currentAccess` so `resolveTenantContext` fills the access lists and
   * stamps the revision read with them.
   */
  currentAccess(organisationId: string, accessToken: string): Promise<AccessRecord>;
}

/** Narrow on purpose: enough for the two Auth calls and easy to fake in a unit test. */
export type FetchImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  /** Optional: tenancy Data API prefers text; Auth paths only need json. */
  text?: () => Promise<string>;
}>;

/**
 * GoTrue's passwordless endpoint (#528). `/auth/v1/signup` needs a password and refuses a magic link.
 * `create_user: true` per the owner's #528 ruling: a first-time invitee has no `auth.users` row yet,
 * and membership, not identity, is the gate (plan §4.2), so an address without access lands on the
 * generic no-access page.
 */
const SUPABASE_OTP_PATH = "/auth/v1/otp";
const SUPABASE_TOKEN_PATH = "/auth/v1/token?grant_type=pkce";
/**
 * GoTrue's own credential endpoint. The password grant is the reason this repo needs no password
 * hashing of its own: the credential is checked where it is stored, and a T-201 PR that added a hashing
 * dependency would be adding a second credential authority to argue with (AGENTS.md §6).
 */
const SUPABASE_PASSWORD_PATH = "/auth/v1/token?grant_type=password";
/** ADR-0003 §5 (#529): the stored refresh token buys a new pair; GoTrue rotates the refresh token on use. */
const SUPABASE_REFRESH_PATH = "/auth/v1/token?grant_type=refresh_token";
const SUPABASE_RECOVER_PATH = "/auth/v1/recover";
/** GoTrue user update — the set-password half of recovery (plan §4.2). Bearer is the session access token. */
const SUPABASE_USER_PATH = "/auth/v1/user";

/**
 * Kept for tests that assert the refuse-closed seam. Production wiring uses `createTenancyDataApi`.
 */
export function unresolvedTenancyStore(): TenancyStore {
  const refuse = (): never => {
    throw new Error("tenancy store carrier unresolved (issue #37): refusing to guess how identity reaches Postgres");
  };
  return {
    findHost: async () => refuse(),
    findMembership: async () => refuse(),
    policyRevision: async () => refuse(),
  };
}

/**
 * Kept for tests. Production returns `null` from `sessionStore()` when `SESSION_DB` is unbound.
 */
export function unresolvedSessionStore(): SessionStore {
  const refuse = (): never => {
    throw new Error("session store carrier unresolved (#75): refusing to guess how the session row is reached");
  };
  return {
    insert: async () => refuse(),
    find: async () => refuse(),
    revoke: async () => refuse(),
    replaceTokens: async () => refuse(),
  };
}

function sessionTokenCipher(env: Partial<IdentityEnv>): TokenCipher | null {
  const current = env.SESSION_TOKEN_KEY;
  if (!hasUsableSecret(current)) return null;
  const previous = env.SESSION_TOKEN_KEY_PREVIOUS;
  const currentVersion = tokenKeyLabel(current);
  const keys: Record<string, string> = { [currentVersion]: current };
  if (hasUsableSecret(previous)) keys[tokenKeyLabel(previous)] = previous;
  try {
    return createTokenCipher({ currentVersion, keys });
  } catch {
    return null;
  }
}

/**
 * What GoTrue hands back for a completed credential. One reader for both grants, because the password
 * response and the PKCE response have the same shape and a second reader is where a second grant would
 * quietly stop checking something the first one checks: the id being a uuid, the address being present,
 * the pair being present and unexpired.
 */
function readAuthPayload(payload: unknown, now: number): IdentityExchange {
  const user = (payload as { user?: unknown } | null)?.user as
    | { id?: unknown; email?: unknown; email_confirmed_at?: unknown; app_metadata?: unknown; identities?: unknown }
    | undefined;
  if (!user || typeof user.id !== "string" || !z.uuid().safeParse(user.id).success) {
    return { ok: false, reason: "invalid_or_expired" };
  }
  if (typeof user.email !== "string") return { ok: false, reason: "invalid_or_expired" };
  const accessToken = (payload as { access_token?: unknown } | null)?.access_token;
  const refreshToken = (payload as { refresh_token?: unknown } | null)?.refresh_token;
  const expiresIn = (payload as { expires_in?: unknown } | null)?.expires_in;
  if (typeof accessToken !== "string" || accessToken.length === 0) return { ok: false, reason: "invalid_or_expired" };
  if (typeof refreshToken !== "string" || refreshToken.length === 0) return { ok: false, reason: "invalid_or_expired" };
  if (typeof expiresIn !== "number" || !Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
    return { ok: false, reason: "invalid_or_expired" };
  }
  return {
    ok: true,
    userId: user.id,
    email: user.email,
    emailVerified: typeof user.email_confirmed_at === "string",
    accessToken,
    refreshToken,
    tokenExpiresAt: now + expiresIn,
    // Which provider the identity came from, and (for Entra) which tenant issued it. Both are read
    // defensively: an identity that names no provider is treated as the mail one, and an identity with
    // no readable issuer is refused by the Entra gate rather than waved through.
    provider: readStringField(user.app_metadata, "provider"),
    issuerTenantId: issuerTenantIdOf(user),
  };
}

function readStringField(container: unknown, key: string): string | undefined {
  if (typeof container !== "object" || container === null) return undefined;
  const value = (container as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The issuing Entra tenant id. Supabase keeps the IdP's claims in `identity_data` on the linked
 * identity and copies a few onto `app_metadata`, and which of the two carries `tid` for the `azure`
 * provider is a provider detail not yet seen on staging — so both places are read, in a fixed order,
 * and an unreadable issuer is a refusal. When several linked identities carry a `tid`, the most
 * recently signed-in `azure` one wins (`last_sign_in_at`); anything else is a last-resort scan so a
 * payload that only labels the provider elsewhere still surfaces a value. Confirm `tid` and
 * `email_confirmed_at` / `xms_edov` on the T-004 staging run (N3 on #181).
 */
function issuerTenantIdOf(user: { app_metadata?: unknown; identities?: unknown }): string | null {
  const direct = readStringField(user.app_metadata, "tid");
  if (direct !== undefined) return direct;
  const identities = Array.isArray(user.identities) ? user.identities : [];

  type IdentityRow = { provider?: unknown; identity_data?: unknown; last_sign_in_at?: unknown };
  const azureWithTid: Array<{ tid: string; lastSignIn: number }> = [];
  for (const raw of identities) {
    if (typeof raw !== "object" || raw === null) continue;
    const identity = raw as IdentityRow;
    if (identity.provider !== "azure" && identity.provider !== "microsoft") continue;
    const tid = readStringField(identity.identity_data, "tid");
    if (tid === undefined) continue;
    const stamp = typeof identity.last_sign_in_at === "string" ? Date.parse(identity.last_sign_in_at) : Number.NaN;
    azureWithTid.push({ tid, lastSignIn: Number.isFinite(stamp) ? stamp : 0 });
  }
  if (azureWithTid.length > 0) {
    azureWithTid.sort((a, b) => b.lastSignIn - a.lastSignIn);
    return azureWithTid[0]?.tid ?? null;
  }

  for (const identity of identities) {
    const fromIdentity = readStringField((identity as { identity_data?: unknown } | null)?.identity_data, "tid");
    if (fromIdentity !== undefined) return fromIdentity;
  }
  return null;
}

/**
 * A provider that is down (5xx) or throttling this Worker (429) has said nothing about the code or the
 * password, so it is a fault the handlers answer `unavailable` to, never a bad link or credential (#44).
 */
function refuseProviderFault(status: number, what: string): void {
  if (status >= 500 || status === 429) throw new Error(`auth ${what} refused with status ${status}`);
}

/**
 * The session body of a completed exchange. A body that does not parse is a bad answer (`undefined`);
 * a body the call's time bound cut off is a fault and is rethrown, because a stalled provider has said
 * nothing about the code or the password either.
 */
async function readExchangeBody(response: { json: () => Promise<unknown> }): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") throw error;
    return undefined;
  }
}

export function buildIdentityPorts(
  env: Partial<IdentityEnv>,
  options: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): IdentityPorts {
  const fetchImpl: FetchImpl = options.fetchImpl ?? ((fetch as unknown) as FetchImpl);
  // Every Auth call and tenancy read here carries this bound, body included, so a stalled Supabase
  // ends as the fault it is instead of holding the sign-in request open (`SIGNIN_CALL_TIMEOUT_MS`).
  const timeoutMs = options.timeoutMs ?? SIGNIN_CALL_TIMEOUT_MS;
  const bounded = (): AbortSignal => AbortSignal.timeout(timeoutMs);
  const baseUrl = typeof env.SUPABASE_URL === "string" ? env.SUPABASE_URL.replace(/\/+$/, "") : "";
  const boundKey = typeof env.SUPABASE_ANON_KEY === "string" ? env.SUPABASE_ANON_KEY : "";
  // A privileged key is never a legal value for this binding (#385 ruling, FAQ-0027): it is treated
  // as unbound, so Auth REST, `updatePassword` and the tenancy reads refuse exactly as for a missing
  // binding, before any request. The value itself is never logged or thrown.
  const anonKey = isPrivilegedKey(boundKey) ? "" : boundKey;

  const authHeaders = (): Record<string, string> => {
    if (baseUrl.length === 0 || anonKey.length === 0) {
      throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
    }
    return { apikey: anonKey, authorization: `Bearer ${anonKey}`, "content-type": "application/json" };
  };

  const tenancy =
    baseUrl.length > 0 && anonKey.length > 0
      ? createTenancyDataApi({
          supabaseUrl: baseUrl,
          anonKey,
          timeoutMs,
          fetchImpl: async (url, init) => {
            const response = await fetchImpl(url, {
              method: init.method,
              headers: init.headers,
              body: init.body ?? "",
              ...(init.signal === undefined ? {} : { signal: init.signal }),
            });
            return {
              ok: response.ok,
              status: response.status,
              text: async () => (response.text ? response.text() : JSON.stringify(await response.json())),
            };
          },
        })
      : null;

  const sessionStore = createSessionStore({
    binding: env.SESSION_DB ?? null,
  });
  // T-201 (#182, #183, #184): the reset revocation over the same carrier. Null when unbound, and the
  // port is then left out of the object below rather than stubbed (see the note at its end).
  const revokeUserSessions = createUserSessionRevoker({
    binding: env.SESSION_DB ?? null,
  });

  return {
    findHost: async (host) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.findHost(host);
    },
    // T-201 (#557): whether the login page offers Microsoft. A throw hides the button (login-view.ts).
    entraSignInAvailable: async (host) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.entraSignInAvailable(host);
    },
    findMembership: async (organisationId, accessToken) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.findMembership(organisationId, accessToken);
    },
    policyRevision: async (organisationId, accessToken) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.policyRevision(organisationId, accessToken);
    },
    currentAccess: async (organisationId, accessToken) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.currentAccess(organisationId, accessToken);
    },
    // T-201 (#186): `redeem_invitation_v1` as the user, so the database reads who and which address.
    redeemInvitation: async ({ organisationId, accessToken, invitationToken }) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.redeemInvitation(organisationId, accessToken, invitationToken);
    },
    ownDisplayName: async ({ organisationId, accessToken }) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.ownDisplayName(organisationId, accessToken);
    },
    saveOwnDisplayName: async ({ organisationId, accessToken, displayName }) => {
      if (tenancy === null) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      return tenancy.saveOwnDisplayName(organisationId, accessToken, displayName);
    },
    sessionStore: () => sessionStore,
    ...(revokeUserSessions === null ? {} : { revokeUserSessions }),
    tokenCipher: () => sessionTokenCipher(env),

    now: () => Math.floor(Date.now() / 1000),
    signingSecret: () => env.IDENTITY_SESSION_KEY ?? null,

    rateLimitKey: async ({ host, material }) => bytesToBase64Url(await hmacBytes(env.IDENTITY_SESSION_KEY ?? "", `${host}|${material}`)),

    allowRequest: async (key) => {
      const limiter = env.IDENTITY_RATE_LIMITER;
      if (!limiter) throw new Error("IDENTITY_RATE_LIMITER binding missing");
      const { success } = await limiter.limit({ key });
      return success;
    },

    allowIpRequest: async (key) => {
      const limiter = env.IDENTITY_IP_RATE_LIMITER;
      if (!limiter) throw new Error("IDENTITY_IP_RATE_LIMITER binding missing");
      const { success } = await limiter.limit({ key });
      return success;
    },

    allowEmailRequest: async (key) => {
      const limiter = env.IDENTITY_EMAIL_RATE_LIMITER;
      if (!limiter) throw new Error("IDENTITY_EMAIL_RATE_LIMITER binding missing");
      const { success } = await limiter.limit({ key });
      return success;
    },

    async sendMagicLink({ email, redirectTo, codeVerifier }) {
      const headers = authHeaders();
      const challenge = await sha256Base64Url(codeVerifier);
      // Same wire as recovery (#201): redirect_to on the query, PKCE flat in the body. The supabase-js
      // `options` object is a client shape; on the wire GoTrue ignores it, so the email would carry
      // no challenge and the default redirect.
      const otpUrl = new URL(`${baseUrl}${SUPABASE_OTP_PATH}`);
      otpUrl.searchParams.set("redirect_to", redirectTo);
      const response = await fetchImpl(otpUrl.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({
          email,
          create_user: true,
          code_challenge: challenge,
          code_challenge_method: "s256",
        }),
        signal: bounded(),
      });
      if (response.status === 429) return "throttled";
      if (!response.ok) throw new Error(`auth otp refused with status ${response.status}`);
      return "accepted";
    },

    // #529: the refresh grant behind `readLiveSessionTokens`. Missing or privileged bindings throw
    // before any request (authHeaders). #641: only a 400 means the provider refused the refresh
    // token, and it is `"refused"`. Every other status (401 and 403 for a rejected key, 409, 429,
    // 5xx) and a malformed answer are null, a fault, and the caller turns null and a throw into
    // `refresh_failed` without ever reading the error text. The bound matters most here: this call
    // sits on every signed-in request. A stall before the headers is a throw, and a body the bound
    // cut off is the same null as a malformed one.
    tokenRefresher: (): TokenRefreshProvider => ({
      async refresh({ refreshToken, now }): Promise<SupabaseTokens | "refused" | null> {
        const headers = authHeaders();
        const response = await fetchImpl(`${baseUrl}${SUPABASE_REFRESH_PATH}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ refresh_token: refreshToken }),
          signal: bounded(),
        });
        if (response.status === 400) return "refused";
        if (!response.ok) return null;
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          return null;
        }
        const body = (payload ?? {}) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
        if (typeof body.access_token !== "string" || body.access_token.length === 0) return null;
        if (typeof body.refresh_token !== "string" || body.refresh_token.length === 0) return null;
        if (typeof body.expires_in !== "number" || !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0) {
          return null;
        }
        return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: now + body.expires_in };
      },
    }),

    async exchangeLoginCode({ code, codeVerifier }): Promise<IdentityExchange> {
      const headers = authHeaders();
      const response = await fetchImpl(`${baseUrl}${SUPABASE_TOKEN_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ auth_code: code, code_verifier: codeVerifier }),
        signal: bounded(),
      });
      refuseProviderFault(response.status, "code exchange");
      if (!response.ok) return { ok: false, reason: "invalid_or_expired" };
      const payload = await readExchangeBody(response);
      if (payload === undefined) return { ok: false, reason: "invalid_or_expired" };
      return readAuthPayload(payload, Math.floor(Date.now() / 1000));
    },

    async exchangePasswordCredentials({ email, password }): Promise<IdentityExchange> {
      const headers = authHeaders();
      // The credential is posted to the provider that stores it, over the anon key like every other
      // Auth call here, and it appears in no log line this module writes.
      const response = await fetchImpl(`${baseUrl}${SUPABASE_PASSWORD_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email, password }),
        signal: bounded(),
      });
      // GoTrue answers a wrong password and an unknown address the same way (400 "Invalid login
      // credentials"), which is exactly the indistinguishability the handler wants; anything else that
      // is not a well-formed session is the same closed reason too, except a fault of the provider's own.
      refuseProviderFault(response.status, "password grant");
      if (!response.ok) return { ok: false, reason: "invalid_or_expired" };
      const payload = await readExchangeBody(response);
      if (payload === undefined) return { ok: false, reason: "invalid_or_expired" };
      return readAuthPayload(payload, Math.floor(Date.now() / 1000));
    },

    async sendPasswordRecovery({ email, redirectTo, codeVerifier }) {
      const headers = authHeaders();
      const challenge = await sha256Base64Url(codeVerifier);
      // GoTrue wire (#201): redirect_to is the query; PKCE fields sit at the top of the body. Nesting
      // them under `options` is the supabase-js client shape and is ignored on the wire, so the email
      // would carry no challenge and the default redirect.
      const recoverUrl = new URL(`${baseUrl}${SUPABASE_RECOVER_PATH}`);
      recoverUrl.searchParams.set("redirect_to", redirectTo);
      const response = await fetchImpl(recoverUrl.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({
          email,
          code_challenge: challenge,
          code_challenge_method: "s256",
        }),
        signal: bounded(),
      });
      if (response.status === 429) return "throttled";
      if (!response.ok) throw new Error(`auth recover refused with status ${response.status}`);
      return "accepted";
    },

    async updatePassword({ accessToken, password }) {
      if (baseUrl.length === 0 || anonKey.length === 0) {
        throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
      }
      // The user's own access token authorizes the change; the anon key is only the project binding.
      // The password itself never appears in a log line this module writes.
      const response = await fetchImpl(`${baseUrl}${SUPABASE_USER_PATH}`, {
        method: "PUT",
        headers: {
          apikey: anonKey,
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ password }),
        signal: bounded(),
      });
      if (response.status === 400 || response.status === 422) return "rejected";
      if (response.status >= 500) throw new Error(`auth user update failed with status ${response.status}`);
      return response.ok ? "updated" : "refused";
    },

    supabaseBaseUrl: () => (baseUrl.length > 0 ? baseUrl : null),

    // T-201 (#185): the issuer policy, keyed on the routed host and read as the user. Without the
    // Supabase bindings it is **absent**, not stubbed: `POST /auth/entra` checks for the port before it
    // hands a browser to Microsoft, and a port that exists and throws would let that hand-off happen for
    // a sign-in certain to be refused. `revokeUserSessions` above follows the same rule.
    ...(tenancy === null
      ? {}
      : {
          allowedEntraIssuers: async ({ host, accessToken }: { host: string; accessToken: string }) =>
            tenancy.allowedEntraIssuers(host, accessToken),
        }),
  };
}
