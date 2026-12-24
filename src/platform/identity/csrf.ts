import { NormalizedHost } from "@/contracts/keys";

import { SESSION_TTL_SECONDS, sessionCookieId } from "./session";
import {
  bytesToBase64Url,
  hasUsableSecret,
  hmacBytes,
  randomToken,
  safeEqualStrings,
  signToken,
  verifyToken,
  type TokenClaims,
} from "./signed-token";

/**
 * CSRF protection for the state-changing endpoints (plan §4.2: "SameSite alone is
 * insufficient protection against sibling subdomains; require exact `Origin` validation and CSRF
 * protection for state-changing endpoints").
 *
 * The token is issued by the server into the page's form and signed with a key the browser cannot
 * read, so a page cannot forge one. It is bound to the host that issued it, so a token from one tenant
 * is refused on another. A POST needs both the token and the exact `Origin`.
 *
 * There are two kinds (#551), and each check refuses the other kind:
 *   * **Sign-in pages** (`issueCsrfToken`): 30 minutes, bound to the host. There is no session yet, so
 *     anyone can open the page and fetch a genuine token. On these forms the `Origin` check is the main
 *     control, with `Sec-Fetch-Site` beside it (`readGuardedFormRequest`, #627).
 *   * **Signed-in pages** (`issueSessionCsrfToken`): as long as a session can last, and bound to the
 *     session cookie of the request that opened the page, so nobody else's token is accepted.
 */

export const CSRF_FIELD_NAME = "csrf_token";
export const CSRF_TTL_SECONDS = 30 * 60;
const CSRF_TYPE = "csrf";
const SESSION_CSRF_TYPE = "csrf_session";

/** For a form or admin action whose token was refused. The page keeps what was typed. */
export const STALE_PAGE_MESSAGE =
  "This page is out of date, so nothing was saved. Copy anything you typed, then reload the page or sign in again.";

export type CsrfRejection = "missing" | "malformed" | "bad_signature" | "expired" | "host_mismatch";

/** `no_session`: a genuine token for this host, on a request that carries no session cookie. */
export type SessionCsrfRejection = CsrfRejection | "no_session" | "session_mismatch";
export type SessionCsrfCheck = { ok: true } | { ok: false; reason: SessionCsrfRejection };

export type CsrfCheck = { ok: true } | { ok: false; reason: CsrfRejection };

export async function issueCsrfToken(input: { host: string; secret: string; now: number }): Promise<string> {
  if (!NormalizedHost.safeParse(input.host).success) throw new Error("csrf host must be a normalized host");
  return signToken(
    { typ: CSRF_TYPE, jti: randomToken(16), host: input.host, iat: input.now, exp: input.now + CSRF_TTL_SECONDS },
    input.secret,
  );
}

export async function verifyCsrfToken(input: {
  token: string | null | undefined;
  host: string;
  secret: string;
  now: number;
}): Promise<CsrfCheck> {
  const read = await readGenuineToken(input, CSRF_TYPE);
  if (!read.ok) return read;
  if (input.now >= read.exp) return { ok: false, reason: "expired" };
  return { ok: true };
}

/**
 * The token of a signed-in page, or null when the request carries no session cookie. It holds an HMAC
 * of the session id, never the id itself: the cookie is `HttpOnly` and the page must not reveal it.
 */
export async function issueSessionCsrfToken(input: {
  host: string;
  secret: string;
  now: number;
  cookieHeader: string | null | undefined;
}): Promise<string | null> {
  if (!NormalizedHost.safeParse(input.host).success) throw new Error("csrf host must be a normalized host");
  const binding = await sessionBinding(input.cookieHeader, input.secret);
  if (binding === null) return null;
  return signToken(
    {
      typ: SESSION_CSRF_TYPE,
      jti: randomToken(16),
      host: input.host,
      session: binding,
      iat: input.now,
      exp: input.now + SESSION_TTL_SECONDS,
    },
    input.secret,
  );
}

/**
 * The check for every signed-in action. Expiry is decided last, so `expired` means the token is
 * genuine, for this host and for the session on this request, and only too old.
 */
export async function verifySessionCsrfToken(input: {
  token: string | null | undefined;
  host: string;
  secret: string;
  now: number;
  cookieHeader: string | null | undefined;
}): Promise<SessionCsrfCheck> {
  const read = await readGenuineToken(input, SESSION_CSRF_TYPE);
  if (!read.ok) return read;
  if (typeof read.claims.session !== "string") return { ok: false, reason: "malformed" };
  const binding = await sessionBinding(input.cookieHeader, input.secret);
  if (binding === null) return { ok: false, reason: "no_session" };
  if (!safeEqualStrings(read.claims.session, binding)) return { ok: false, reason: "session_mismatch" };
  if (input.now >= read.exp) return { ok: false, reason: "expired" };
  return { ok: true };
}

/** The `:` keeps this message apart from every token payload signed with the same key (base64url). */
async function sessionBinding(cookieHeader: string | null | undefined, secret: string): Promise<string | null> {
  const sessionId = sessionCookieId(cookieHeader);
  return sessionId === null ? null : bytesToBase64Url(await hmacBytes(secret, `csrf-session:${sessionId}`));
}

/** Signed by this server, of the wanted kind, for this host. The caller still checks the expiry. */
async function readGenuineToken(
  input: { token: string | null | undefined; host: string; secret: string },
  type: string,
): Promise<{ ok: true; claims: TokenClaims; exp: number } | { ok: false; reason: CsrfRejection }> {
  if (input.token === undefined || input.token === null || input.token.length === 0) {
    return { ok: false, reason: "missing" };
  }
  if (!hasUsableSecret(input.secret)) return { ok: false, reason: "missing" };

  const claims = await verifyToken(input.token, input.secret);
  if (claims === null) return { ok: false, reason: "bad_signature" };
  // The `typ` claim is what stops a session or login-state token from being replayed as CSRF proof,
  // or a CSRF token from being read as a session, or one kind of CSRF token as the other.
  if (claims.typ !== type) return { ok: false, reason: "malformed" };

  const host = claims.host;
  const exp = claims.exp;
  if (typeof host !== "string" || typeof exp !== "number") return { ok: false, reason: "malformed" };
  if (host !== input.host) return { ok: false, reason: "host_mismatch" };
  return { ok: true, claims, exp };
}
