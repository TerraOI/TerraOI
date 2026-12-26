import type { HostAdapterOptions } from "@/platform/tenancy/host";
import type { HostRecord } from "@/platform/tenancy/resolve-tenant-context";

import { clearedCookie, isHttpsUrl } from "./cookie";
import { issueSessionCsrfToken, verifySessionCsrfToken } from "./csrf";
import { LOGIN_PATH, loginRedirect, redirectSameHost, readCappedBody, statusOnly } from "./http-response";
import { MAX_PASSWORD_CHARS } from "./password-signin";
import { MAX_BODY_BYTES } from "./request-magic-link";
import { readLiveSessionTokens, SESSION_COOKIE_BASE, type TokenRefreshProvider } from "./session";
import {
  clearSetPasswordGrant,
  verifySetPasswordGrant,
  type SetPasswordGrantRejection,
} from "./set-password-grant";
import type { SessionStore, TokenCipher } from "./session-store";
import type { SignInCompletionPorts } from "./signin-completion";
import { checkIpRateLimit, checkRateLimit, reportMisroutedHttp, resolveActiveTenantHost } from "./signin-request";
import { hasUsableSecret } from "./signed-token";

/**
 * The missing half of password recovery (plan §4.2): after a recovery link completes and the user's
 * other sessions on this host are revoked, the browser lands here to set a **new** password through
 * GoTrue's `PUT /auth/v1/user`. Without this step a completed recovery is only a second magic link —
 * the forgotten password is still the credential (#181 B1).
 *
 * The recovery completion already issued a host-only session whose sealed access token is what
 * authorizes the update, **and** a short-lived set-password grant cookie bound to that user on this
 * host. An ordinary signed-in session without the grant is refused (Round-2 on #181). This surface
 * never accepts a password-reset token in the URL or a user id from the form. The organization still
 * comes only from the routed host.
 *
 * Until the new password is saved the old one still signs in, so the revocation done when the link was
 * opened is not enough. Saving it revokes every session of the user again, this one included, and the
 * user signs in with the new password (#626, ADR-0003 §4). A save that ends without a clear answer may
 * have gone through, so it revokes the same way (#916).
 */

/** Where a completed recovery redirects; owned by this packet (`src/app/(tenant)/account/…`). */
export const SET_PASSWORD_PATH = "/account/set-password";

/** Plan §4.2 / archived M1 surface: minimum length before the provider is dialed. */
export const MIN_PASSWORD_LENGTH = 10;

export type SetPasswordOutcome = "unavailable" | "rejected";

/** `rejected`: Supabase refused the password (400, 422). `refused`: any other clear answer that is not a success. */
export type PasswordUpdateResult = "updated" | "rejected" | "refused";

/** `revokeUserSessions` is absent when `SESSION_DB` is unbound: the password is then not changed (#626). */
export interface SetPasswordPorts extends Pick<SignInCompletionPorts, "revokeUserSessions"> {
  now(): number;
  signingSecret(): string | null;
  sessionStore(): SessionStore | null;
  tokenCipher(): TokenCipher | null;
  /** #529: refreshes the pair inside the ADR-0003 §5 skew. */
  tokenRefresher(): TokenRefreshProvider;
  findHost(host: string): Promise<HostRecord | null>;
  /**
   * GoTrue `PUT /auth/v1/user` with the session's access token. The password never appears in a log
   * line this module writes. A throw means that nobody knows whether the password was saved: a timeout,
   * a network error or a 5xx (#916).
   */
  updatePassword(input: { accessToken: string; password: string }): Promise<PasswordUpdateResult>;
  /** Limiter identity: adapter hashes `host|material` (same shape as `SignInRequestPorts`). */
  rateLimitKey(input: { host: string; material: string }): Promise<string>;
  allowRequest(key: string): Promise<boolean>;
  /** #547: the per-IP sign-in limit, checked before `allowRequest`. */
  allowIpRequest(key: string): Promise<boolean>;
}

export type SetPasswordView =
  | { kind: "form"; host: string; csrfToken: string; outcome: SetPasswordOutcome | null }
  /** A live session whose recovery grant is missing or expired: words only, nothing to submit. */
  | { kind: "expired" }
  | { kind: "redirect"; response: Response };

/**
 * GET half: a live recovery grant + session on this host is required. No session → login. A session
 * without the grant → `expired`, never a form that would accept a password for an ordinary visit. The
 * grant decides that, not `?outcome=`.
 */
export async function buildSetPasswordView(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: SetPasswordPorts;
  outcome?: unknown;
}): Promise<SetPasswordView> {
  const { ports } = input;
  // A registry read that throws (unbound Supabase bindings) lands on login as "unavailable", not a
  // page error (T-102, AUD-001).
  const tenant = await resolveActiveTenantHost({ request: input.request, hostOptions: input.hostOptions, ports });
  if (!tenant.ok) return { kind: "redirect", response: tenant.response };
  const { host } = tenant;

  const secret = ports.signingSecret();
  if (!hasUsableSecret(secret)) {
    return { kind: "redirect", response: loginRedirect(host, "unavailable", []) };
  }

  const sessionStore = ports.sessionStore();
  const tokenCipher = ports.tokenCipher();
  if (sessionStore === null || tokenCipher === null) {
    return { kind: "redirect", response: loginRedirect(host, "unavailable", []) };
  }

  const tokens = await readLiveSessionTokens({
    cookieHeader: input.request.headers.get("cookie"),
    host,
    now: ports.now(),
    store: sessionStore,
    cipher: tokenCipher,
    provider: ports.tokenRefresher(),
  });
  if (!tokens.ok) {
    return { kind: "redirect", response: loginRedirect(host, "unavailable", []) };
  }

  const grant = await verifySetPasswordGrant({
    cookieHeader: input.request.headers.get("cookie"),
    host,
    userId: tokens.userId,
    secret,
    now: ports.now(),
  });
  if (!grant.ok) {
    if (grantRanOut(grant.reason)) return { kind: "expired" };
    return { kind: "redirect", response: loginRedirect(host, "unavailable", []) };
  }

  const cookieHeader = input.request.headers.get("cookie");
  const csrfToken = await issueSessionCsrfToken({ host, secret, now: ports.now(), cookieHeader });
  if (csrfToken === null) return { kind: "redirect", response: loginRedirect(host, "unavailable", []) };
  return {
    kind: "form",
    host,
    csrfToken,
    outcome: safeSetPasswordOutcome(input.outcome),
  };
}

/**
 * `POST /auth/set-password` — CSRF + session-bound GoTrue password update, then every session of the
 * user is revoked and the browser goes to login (#626).
 */
export async function handleSetPassword(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: SetPasswordPorts;
}): Promise<Response> {
  const { ports } = input;
  if (input.request.method !== "POST") return statusOnly(405);

  const tenant = await resolveActiveTenantHost({ request: input.request, hostOptions: input.hostOptions, ports });
  if (!tenant.ok) return tenant.response;
  const { host } = tenant;

  if (input.request.headers.get("origin") !== `https://${host}`) return statusOnly(403);
  // Logged only: saving the password finishes over http too (#632).
  reportMisroutedHttp({ request: input.request, host, step: "set-password" });

  const contentType = (input.request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") return statusOnly(415);

  const secret = ports.signingSecret();
  if (!hasUsableSecret(secret)) return loginRedirect(host, "unavailable", []);

  let body: string | null;
  try {
    body = await readCappedBody(input.request, MAX_BODY_BYTES);
  } catch {
    // The body broke off: a bad request, and the password is not changed (#470).
    return statusOnly(400);
  }
  if (body === null) return statusOnly(413);
  const form = new URLSearchParams(body);

  const cookieHeader = input.request.headers.get("cookie");
  const csrf = await verifySessionCsrfToken({
    token: form.get("csrf_token"),
    host,
    secret,
    now: ports.now(),
    cookieHeader,
  });
  // A genuine token whose session is gone gets the same answer as the session read below gives.
  if (!csrf.ok) return csrf.reason === "no_session" ? loginRedirect(host, "unavailable", []) : statusOnly(403);

  const sessionStore = ports.sessionStore();
  const tokenCipher = ports.tokenCipher();
  if (sessionStore === null || tokenCipher === null) {
    return loginRedirect(host, "unavailable", []);
  }

  const tokens = await readLiveSessionTokens({
    cookieHeader,
    host,
    now: ports.now(),
    store: sessionStore,
    cipher: tokenCipher,
    provider: ports.tokenRefresher(),
  });
  if (!tokens.ok) return loginRedirect(host, "unavailable", []);

  const grant = await verifySetPasswordGrant({
    cookieHeader,
    host,
    userId: tokens.userId,
    secret,
    now: ports.now(),
  });
  if (!grant.ok) {
    // Login would send this live session on to "/", and the user would believe the password changed.
    if (grantRanOut(grant.reason)) return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=expired`, []);
    return loginRedirect(host, "unavailable", []);
  }

  // A password that is saved without ending the user's sessions is not a reset, so this is refused before
  // the save. Not login: it would send this live session on to "/", as if the password had changed.
  if (typeof ports.revokeUserSessions !== "function") {
    console.error("set-password refused", { host, step: "session_revocation", reason: "unwired" });
    return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=unavailable`, []);
  }

  // Per-user budget on this host: not shared with Entra start or malformed-address posts (B2/N4). A
  // limiter that cannot answer (unbound binding) refuses the same way, before GoTrue (T-102).
  const ipLimit = await checkIpRateLimit({ host, request: input.request, ports });
  if (ipLimit !== "allowed") {
    return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=unavailable`, []);
  }
  const limit = await checkRateLimit({ host, material: `set-password|${tokens.userId}`, ports });
  if (limit !== "allowed") {
    return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=unavailable`, []);
  }

  const password = form.get("password");
  const confirm = form.get("confirm");
  if (
    password === null ||
    confirm === null ||
    password !== confirm ||
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_CHARS
  ) {
    return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=rejected`, []);
  }

  let result: PasswordUpdateResult | "unknown";
  try {
    result = await ports.updatePassword({ accessToken: tokens.tokens.accessToken, password });
  } catch {
    result = "unknown";
  }
  if (result === "rejected") {
    return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=rejected`, []);
  }
  if (result !== "updated") console.error("set-password failed", { host, step: "updatePassword" });
  if (result === "refused") {
    return redirectSameHost(host, `${SET_PASSWORD_PATH}?outcome=unavailable`, []);
  }

  // Before anything else that could fail: the password may be saved by now (#916).
  const revoked = await revokeAfterSave(ports, { userId: tokens.userId, host });
  if (!revoked) console.error("set-password failed", { host, step: "session_revocation" });

  const secureTransport = isHttpsUrl(input.request.url);
  // The session cookie goes either way. Its row is revoked, or, if the revocation failed, may still be
  // live, and login would send a live session on to "/" as if the reset had succeeded.
  const signedOut = [clearedCookie(SESSION_COOKIE_BASE, secureTransport), clearSetPasswordGrant(secureTransport)];
  // The password is, or may be, saved, so the form would wrongly ask for it again: login says only that
  // the service is unavailable.
  if (!revoked || result === "unknown") return loginRedirect(host, "unavailable", signedOut);
  return redirectSameHost(host, LOGIN_PATH, signedOut);
}

/** One retry (#626). `false` means that neither attempt ran the revocation. */
async function revokeAfterSave(ports: SetPasswordPorts, input: { userId: string; host: string }): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if ((await ports.revokeUserSessions?.({ ...input, now: ports.now() })) === true) return true;
    } catch {
      // Tried again, then logged by the caller without the error: it may name the user.
    }
  }
  return false;
}

/** A browser drops an expired grant cookie, so a grant that ran out usually arrives as a missing one. */
function grantRanOut(reason: SetPasswordGrantRejection): boolean {
  return reason === "missing" || reason === "expired";
}

function safeSetPasswordOutcome(raw: unknown): SetPasswordOutcome | null {
  if (raw === "unavailable" || raw === "rejected") return raw;
  return null;
}
