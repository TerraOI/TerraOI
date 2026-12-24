import { z } from "zod";

import { NormalizedHost } from "@/contracts/keys";

import { cookieName, isDevelopmentRuntime, parseCookieHeader, type CookieSpec } from "./cookie";
import { randomToken } from "./signed-token";
import {
  SESSION_ID_SHAPE,
  isUsableTokenPair,
  sessionStoreKey,
  type SessionStore,
  type StoredSession,
  type SupabaseTokens,
  type TokenCipher,
} from "./session-store";

/**
 * The tenant session carrier, per the supervisor's #37 decision (option b), recorded in
 * [ADR-0003](../../../docs/decisions/0003-session-and-identity-carrier.md).
 *
 * `__Host-toi_session` holds an **opaque random id** — 32 bytes, base64url — and nothing else. No
 * `sub`, no host, no expiry, no claim of any kind: the cookie means something only as a lookup key
 * into a server-side row. Everything that authenticates lives behind the `SessionStore` port in
 * `session-store.ts`, keyed by a hash of the id: the user, the host the session was issued on, the
 * created/expires/revoked timestamps, and the user's Supabase token pair encrypted at rest.
 *
 * What that buys, and why the old self-contained record could not:
 *   * **Revocation.** Sign-out sets `revoked_at`, so a stolen cookie stops working immediately
 *     instead of at the 8-hour expiry. This is the one property a signed cookie cannot have.
 *   * **No token in the browser.** The verified user's Supabase tokens stay on the server, which is
 *     #37's hard condition: a browser holding a user token could call `register_source_version_v1`
 *     directly and skip the byte verification the Worker performs. `readSessionTokens` exists for the
 *     server half only and is never reachable from a page or a route response.
 *   * **A leak of the table is not a leak of credentials.** The row key is a one-way digest of the
 *     cookie value, and the tokens are sealed under the `SESSION_TOKEN_KEY` Worker binding.
 *
 * What has NOT changed: the session is still never a membership claim. Every request re-resolves the
 * organization from the routed host and the current `organisation_memberships` row (T-101's resolver),
 * so a removed member loses access on the next request however fresh this cookie is. The signed-token
 * envelope from #30 stays, for CSRF and the login state — see `csrf.ts` and `login-state.ts`.
 */

export const SESSION_COOKIE_BASE = "toi_session";
/** A working day, and no longer: a long-lived cookie only ever widens a theft window (#37: 8 h). */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export { SESSION_ID_BYTES, SESSION_ID_SHAPE } from "./session-store";

/**
 * Closed set of reasons. `unknown_session` (never issued, or already pruned) is reported separately
 * from `missing` so the log says something useful, and both render the same sign-in surface: no
 * response to a caller ever distinguishes "that id does not exist" from "that id is malformed".
 */
export type SessionRejection =
  | "missing"
  | "malformed"
  | "unknown_session"
  | "revoked"
  | "expired"
  | "host_mismatch"
  | "store_failure";

/**
 * The token half adds three failures that only exist once the row is known to be live. #641: the
 * provider refusing the refresh token (`refresh_refused`) ends the sign-in for good, and every other
 * way a refresh does not happen (`refresh_failed`) is a temporary fault.
 */
export type SessionTokenRejection = SessionRejection | "undecryptable" | "refresh_failed" | "refresh_refused";

/**
 * #641 rule 5: the one mapping from a token read that served no token to the tenancy reason. Every
 * surface uses it, so a refusal asks for a sign-in (401 or a redirect) and a fault says temporarily
 * unavailable (503) wherever the request arrived.
 */
export function tenantFailureForTokenRejection(reason: SessionTokenRejection): "no_session" | "backend_failure" {
  switch (reason) {
    case "refresh_failed":
    case "store_failure":
    case "undecryptable":
      return "backend_failure";
    case "refresh_refused":
    case "missing":
    case "malformed":
    case "unknown_session":
    case "revoked":
    case "expired":
    case "host_mismatch":
      return "no_session";
  }
}

export type SessionRead =
  | { ok: true; userId: string; sessionId: string; expiresAt: number }
  | { ok: false; reason: SessionRejection };

export type SessionTokensRead =
  | { ok: true; userId: string; sessionId: string; tokens: SupabaseTokens }
  | { ok: false; reason: SessionTokenRejection };

/**
 * A provider half, so the refresh rule is testable without a network. #641: `"refused"` means the
 * provider refused the refresh token itself. `null` or a throw is a fault: no usable answer came back.
 */
export interface TokenRefreshProvider {
  refresh(input: { refreshToken: string; now: number }): Promise<SupabaseTokens | "refused" | null>;
}

export interface IssueSessionInput {
  userId: string;
  host: string;
  /** The verified user's Supabase pair, from the PKCE exchange. Stored sealed, never returned. */
  tokens: SupabaseTokens;
  store: SessionStore;
  cipher: TokenCipher;
  /** Seconds since epoch from the caller, so tests control the clock. */
  now: number;
  secureTransport: boolean;
  ttlSeconds?: number;
}

export interface IssuedSession {
  /** The opaque value the browser gets. */
  sessionId: string;
  /** The row key: never sent to the browser, and never equal to the id. */
  sessionKey: string;
  cookie: CookieSpec;
}

type RowLookup =
  | { ok: true; sessionId: string; sessionKey: string; row: StoredSession }
  | { ok: false; reason: SessionRejection };

/** The session cookie as the browser sent it, unchecked. `undefined` when there is none. */
function rawSessionCookie(cookieHeader: string | null | undefined): string | undefined {
  const cookies = parseCookieHeader(cookieHeader);
  // Only a development runtime can ever have received an unprefixed cookie. Outside it, a stray
  // `toi_session` is not a name this server honors, so it is simply not a session (PR #18 N1).
  const developmentName = isDevelopmentRuntime() ? cookieName(SESSION_COOKIE_BASE, false) : null;
  return cookies[cookieName(SESSION_COOKIE_BASE, true)] ?? (developmentName === null ? undefined : cookies[developmentName]);
}

/**
 * The session id on a request, for binding a CSRF token to it (#551). It proves nothing by itself:
 * whether the session is live is still `readSession`'s answer.
 */
export function sessionCookieId(cookieHeader: string | null | undefined): string | null {
  const value = rawSessionCookie(cookieHeader);
  return value !== undefined && SESSION_ID_SHAPE.test(value) ? value : null;
}

/**
 * The single place that decides whether a cookie names a live session on this host. Every guard is
 * evaluated against the **row**, because the cookie carries no claims to check.
 */
async function lookupRow(input: {
  cookieHeader: string | null | undefined;
  host: string;
  now: number;
  store: SessionStore;
}): Promise<RowLookup> {
  if (typeof input.store?.find !== "function" || typeof input.store.revoke !== "function") {
    return { ok: false, reason: "store_failure" };
  }
  const value = rawSessionCookie(input.cookieHeader);
  if (value === undefined || value.length === 0) return { ok: false, reason: "missing" };

  // Shape before lookup: a cookie holding a signed envelope, a Supabase JWT or free text never
  // reaches the store as a query value. That is both an injection guard and the reason a
  // pre-#37 session cookie cannot be replayed as an id.
  if (!SESSION_ID_SHAPE.test(value)) return { ok: false, reason: "malformed" };

  const sessionKey = await sessionStoreKey(value).catch(() => null);
  if (sessionKey === null) return { ok: false, reason: "malformed" };

  let row: StoredSession | null;
  try {
    // Host and clock travel with the lookup so a Hyperdrive store can call
    // `authenticate_session_v1` (which refuses foreign-host / revoked / expired rows in SQL).
    row = await input.store.find({ sessionKey, host: input.host, now: input.now });
  } catch {
    // A database failure is a failed authentication, never a successful one, and never a 500: the
    // caller maps this to the same sign-in surface as `unknown_session`.
    return { ok: false, reason: "store_failure" };
  }
  if (row === null) return { ok: false, reason: "unknown_session" };

  // A row that does not parse was not written by this code path. Refuse it rather than trust it.
  if (typeof row.userId !== "string" || !z.uuid().safeParse(row.userId).success) return { ok: false, reason: "malformed" };
  if (typeof row.host !== "string" || !NormalizedHost.safeParse(row.host).success) return { ok: false, reason: "malformed" };
  if (!Number.isSafeInteger(row.issuedAt) || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= row.issuedAt) {
    return { ok: false, reason: "malformed" };
  }
  if (row.revokedAt !== null && !Number.isSafeInteger(row.revokedAt)) return { ok: false, reason: "malformed" };
  if (typeof row.accessCiphertext !== "string" || typeof row.refreshCiphertext !== "string") {
    return { ok: false, reason: "malformed" };
  }

  // Belt-and-braces with the SQL host predicate: the stored issuing host must still equal the host
  // the edge routed us to (plan §4.1 step 1). A memory store in tests relies on this check alone.
  if (row.host !== input.host) return { ok: false, reason: "host_mismatch" };
  // Revocation is checked before expiry on purpose: "someone revoked this" is the stronger fact, and
  // it is the fact the self-contained cookie could not carry.
  if (row.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (input.now >= row.expiresAt) return { ok: false, reason: "expired" };

  return { ok: true, sessionId: value, sessionKey, row };
}

export async function issueSession(input: IssueSessionInput): Promise<IssuedSession> {
  if (!z.uuid().safeParse(input.userId).success) {
    throw new Error("a session subject must be an identity id");
  }
  if (!NormalizedHost.safeParse(input.host).success) {
    throw new Error("a session host must be a normalized host");
  }
  // Fail closed rather than fall back to the old self-contained cookie: with no store or no cipher
  // there is nowhere safe to put the user's tokens, so there is no session to issue at all.
  if (typeof input.store?.insert !== "function" || typeof input.store.find !== "function") {
    throw new Error("a session store binding is required (#75: the row must be reachable server-side)");
  }
  if (typeof input.cipher?.seal !== "function" || typeof input.cipher.open !== "function") {
    throw new Error("the SESSION_TOKEN_KEY cipher is required: tokens are never stored in the clear");
  }
  if (!isUsableTokenPair(input.tokens, input.now)) {
    throw new Error("a session needs the verified user's unexpired Supabase token pair");
  }
  const ttl = input.ttlSeconds ?? SESSION_TTL_SECONDS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > SESSION_TTL_SECONDS) {
    throw new Error(`session ttl must be a positive number of seconds no greater than ${SESSION_TTL_SECONDS}`);
  }

  // Named before anything is sealed or written: `cookieName` refuses the unprefixed form outside a
  // development runtime, and a row inserted ahead of that refusal would be live with no cookie.
  const sessionCookieName = cookieName(SESSION_COOKIE_BASE, input.secureTransport);

  const sessionId = randomToken(32);
  const sessionKey = await sessionStoreKey(sessionId);
  // Seal before the insert so a row can never be written with plaintext token material, even for the
  // instant between insert and update.
  const accessCiphertext = await input.cipher.seal(input.tokens.accessToken);
  const refreshCiphertext = await input.cipher.seal(input.tokens.refreshToken);
  await input.store.insert({
    sessionKey,
    session: {
      userId: input.userId,
      host: input.host,
      issuedAt: input.now,
      expiresAt: input.now + ttl,
      revokedAt: null,
      keyVersion: input.cipher.keyVersion,
      accessCiphertext,
      refreshCiphertext,
      tokenExpiresAt: input.tokens.expiresAt,
    },
  });

  return {
    sessionId,
    sessionKey,
    // The cookie value is the opaque id. `cookieName` refuses the unprefixed form outside a
    // development runtime, and `serializeSetCookie` refuses a `__Host-` name that is not
    // `Secure` + `Path=/`; neither rule is weakened by the change of carrier.
    cookie: {
      name: sessionCookieName,
      value: sessionId,
      maxAge: ttl,
      secure: input.secureTransport,
      httpOnly: true,
      sameSite: "Lax",
    },
  };
}

/**
 * The only safe reading of a session cookie. The host argument comes from the routed URL
 * (`requestHost` in T-101), never from the cookie or a header.
 */
export async function readSession(input: {
  cookieHeader: string | null | undefined;
  host: string;
  now: number;
  store: SessionStore;
}): Promise<SessionRead> {
  const found = await lookupRow(input);
  if (!found.ok) return found;
  return { ok: true, userId: found.row.userId, sessionId: found.sessionId, expiresAt: found.row.expiresAt };
}

/**
 * Sign-out and revocation (#37): `revoked_at` is set so the cookie stops working now, not at expiry.
 * Revocation is scoped to the issuing host — a company1 cookie cannot touch a company2 row — and a
 * missing or malformed cookie is simply "nothing to revoke", which is not an error to report.
 */
export async function revokeSession(input: {
  cookieHeader: string | null | undefined;
  host: string;
  now: number;
  store: SessionStore;
}): Promise<{ ok: boolean; reason?: SessionRejection }> {
  const found = await lookupRow(input);
  if (!found.ok) return { ok: false, reason: found.reason };
  try {
    await input.store.revoke(found.sessionKey, input.now);
  } catch {
    // Never report a successful sign-out when the row is still live: the browser's cookie is cleared
    // either way, and this is what tells the caller the server half did not happen.
    return { ok: false, reason: "store_failure" };
  }
  return { ok: true };
}

/**
 * The server half: the verified user's token pair, decrypted, for the call that carries their
 * identity into Postgres (#37 half 2). Deliberately a separate call from `readSession`, so a reviewer
 * can see every place that touches token material, and so nothing on a response path can pick them up
 * by accident.
 */
export async function readSessionTokens(input: {
  cookieHeader: string | null | undefined;
  host: string;
  now: number;
  store: SessionStore;
  cipher: TokenCipher;
}): Promise<SessionTokensRead> {
  if (typeof input.cipher?.open !== "function") return { ok: false, reason: "store_failure" };
  const found = await lookupRow(input);
  if (!found.ok) return found;
  const pair = await openPair(found.row, input.cipher);
  if (pair === null) return { ok: false, reason: "undecryptable" };
  return { ok: true, userId: found.row.userId, sessionId: found.sessionId, tokens: pair };
}

async function openPair(row: StoredSession, cipher: TokenCipher): Promise<SupabaseTokens | null> {
  const accessToken = await cipher.open(row.accessCiphertext);
  const refreshToken = await cipher.open(row.refreshCiphertext);
  if (accessToken === null || refreshToken === null) return null;
  return { accessToken, refreshToken, expiresAt: row.tokenExpiresAt };
}

/**
 * Refresh and rotation (#37 asks the ADR to state this rule): the stored access token is used while
 * it is live, and refreshed inside a skew window before its own expiry. Supabase rotates the refresh
 * token on use, so the new pair replaces the old one in the same row — the row key, the session and
 * the cookie never change, which is what keeps a live browser signed in across a rotation.
 *
 * A write-back that loses to a concurrent revocation is reported as `revoked`, not silently retried:
 * the rotated pair must never be restored under a revoked row.
 */
export async function rotateSessionTokens(input: RotateInput): Promise<SessionTokensRead> {
  return (await rotate(input)).read;
}

interface RotateInput {
  cookieHeader: string | null | undefined;
  host: string;
  now: number;
  store: SessionStore;
  cipher: TokenCipher;
  provider: TokenRefreshProvider;
  /** Refresh this many seconds before the access token's own expiry. */
  skewSeconds?: number;
}

/**
 * `rotateSessionTokens`, plus whether the row is worth reading again (#641 rule 3): only after a
 * refused refresh, a failed refresh or a save that threw. A first read that failed, a pair that does
 * not decrypt and a save that lost to a revocation are final.
 */
async function rotate(input: RotateInput): Promise<{ read: SessionTokensRead; reread: boolean }> {
  const final = (read: SessionTokensRead) => ({ read, reread: false });
  const rereadable = (reason: "refresh_refused" | "refresh_failed" | "store_failure") => ({
    read: { ok: false as const, reason },
    reread: true,
  });

  if (typeof input.cipher?.open !== "function" || typeof input.cipher.seal !== "function") {
    return final({ ok: false, reason: "store_failure" });
  }
  if (typeof input.provider?.refresh !== "function") return rereadable("refresh_failed");
  const found = await lookupRow(input);
  if (!found.ok) return final(found);

  const current = await openPair(found.row, input.cipher);
  if (current === null) return final({ ok: false, reason: "undecryptable" });

  const skew = input.skewSeconds ?? REFRESH_SKEW_SECONDS;
  if (found.row.tokenExpiresAt > input.now + skew) {
    return final({ ok: true, userId: found.row.userId, sessionId: found.sessionId, tokens: current });
  }

  let rotated: SupabaseTokens | "refused" | null;
  try {
    rotated = await input.provider.refresh({ refreshToken: current.refreshToken, now: input.now });
  } catch {
    // The provider's error text can name the failure or carry the response body; none of it may
    // travel, and nothing here returns or logs the material it was holding.
    return rereadable("refresh_failed");
  }
  if (rotated === "refused") return rereadable("refresh_refused");
  if (rotated === null || !isUsableTokenPair(rotated, input.now)) return rereadable("refresh_failed");

  const accessCiphertext = await input.cipher.seal(rotated.accessToken);
  const refreshCiphertext = await input.cipher.seal(rotated.refreshToken);
  let replaced: boolean;
  try {
    replaced = await input.store.replaceTokens(
      found.sessionKey,
      {
        keyVersion: input.cipher.keyVersion,
        accessCiphertext,
        refreshCiphertext,
        tokenExpiresAt: rotated.expiresAt,
      },
      input.now,
    );
  } catch {
    // #772: the rotated pair is lost, and the save is not retried. The provider accepts the used
    // refresh token again while it is the parent of the active one, so the next refresh recovers.
    return rereadable("store_failure");
  }
  if (!replaced) return final({ ok: false, reason: "revoked" });

  return final({ ok: true, userId: found.row.userId, sessionId: found.sessionId, tokens: rotated });
}

/** Long enough to avoid a provider call on every request, short enough to never use an expired token. */
export const REFRESH_SKEW_SECONDS = 60;

/**
 * #529: the one read every server path uses to carry the user's identity into Postgres or Auth.
 * It is `rotateSessionTokens` (ADR-0003 §5: refresh inside the skew, rotate in place, a revocation
 * wins) plus one rule (#641, #772) for a refresh that was refused, a refresh that failed, and a new
 * pair whose save threw:
 *
 * the row is read again, and whatever pair it holds is served if that access token has not expired.
 *
 * That covers these cases with one read, and widens nothing: every session guard runs again (host,
 * revoked, expired), and an expired access token is never handed out.
 * - A provider blip inside the skew window: the stored token is still valid for a few seconds.
 * - Two requests holding one refresh token. Supabase rotates on use; inside
 *   `refresh_token_reuse_interval` both get a valid pair, and outside it the second is refused. The
 *   refused one then picks up the first one's write-back from the row. If the re-read comes before
 *   that write lands, that one request answers `refresh_refused`, and the next request is served.
 * - A save that threw: the stored pair is served while it lasts. The save is never retried.
 *
 * When the re-read serves nothing, the answer is the first reason, or the re-read's own when a session
 * guard refused it or the store is down. A save that returned `false` lost to a revocation: it is
 * `revoked`, and the row is not read again.
 *
 * A caller whose work outlasts the default skew passes a longer `skewSeconds` (#684: chat). It only
 * makes the refresh earlier; the rule above is the same.
 */
export async function readLiveSessionTokens(input: {
  cookieHeader: string | null | undefined;
  host: string;
  now: number;
  store: SessionStore;
  cipher: TokenCipher;
  provider: TokenRefreshProvider;
  /** Refresh this many seconds before expiry; `REFRESH_SKEW_SECONDS` when absent. */
  skewSeconds?: number;
}): Promise<SessionTokensRead> {
  const rotated = await rotate(input);
  if (rotated.read.ok || !rotated.reread) return rotated.read;

  const current = await readSessionTokens(input);
  // A pair that no longer decrypts is not a session guard: the first reason stands.
  if (!current.ok) return current.reason === "undecryptable" ? rotated.read : current;
  if (current.tokens.expiresAt > input.now) return current;
  return rotated.read;
}
