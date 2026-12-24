import { clearedCookie, cookieName, isDevelopmentRuntime, parseCookieHeader, type CookieSpec } from "./cookie";
import { randomToken } from "./signed-token";

/**
 * The one-time token of an invitation (#558, #624, ADR-0003 §3d).
 *
 * A confirmed address does not prove that the person was invited by link, so `redeem_invitation_v1` also
 * wants the token from the invitation email. The server that writes the invitation makes the token,
 * gives the database only its SHA-256 and puts the token in the link, after the `#`: a browser never
 * sends that part to a server, so no request log can hold it.
 *
 * Opening the link happens before sign-in, and sign-in may leave the site (mail, Microsoft), so the token
 * waits in a host-only cookie that scripts cannot read. It is not signed: the database decides whether it
 * is right, and it is useless without the invited address.
 */

/** 32 random bytes in base64url, as `randomToken(32)` writes them. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export const INVITATION_COOKIE_BASE = "toi_invitation";
/** Long enough to finish signing in, including waiting for a sign-in email. The link itself lives 7 days. */
export const INVITATION_COOKIE_TTL_SECONDS = 24 * 60 * 60;

export function isInvitationToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

/** `token` goes in the link and nowhere else; `hash` is what `invite_member_v1` stores. */
export async function newInvitationToken(): Promise<{ token: string; hash: string }> {
  const token = randomToken(32);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return { token, hash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") };
}

export function invitationCookie(token: string, secureTransport: boolean): CookieSpec {
  return {
    name: cookieName(INVITATION_COOKIE_BASE, secureTransport),
    value: token,
    maxAge: INVITATION_COOKIE_TTL_SECONDS,
    secure: secureTransport,
    httpOnly: true,
    // Lax, because sign-in comes back from a mail link or from Microsoft as a top-level GET.
    sameSite: "Lax",
  };
}

export function clearInvitationCookie(secureTransport: boolean): CookieSpec {
  return clearedCookie(INVITATION_COOKIE_BASE, secureTransport);
}

export function readInvitationToken(cookieHeader: string | null | undefined): string | null {
  const cookies = parseCookieHeader(cookieHeader);
  const value =
    cookies[cookieName(INVITATION_COOKIE_BASE, true)] ??
    (isDevelopmentRuntime() ? cookies[cookieName(INVITATION_COOKIE_BASE, false)] : undefined);
  return isInvitationToken(value) ? value : null;
}
