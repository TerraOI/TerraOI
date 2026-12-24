import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { clearedCookie, serializeSetCookie } from "./cookie";
import { issueCsrfToken, verifyCsrfToken } from "./csrf";
import {
  LOGIN_STATE_COOKIE_BASE,
  LOGIN_STATE_TTL_SECONDS,
  createLoginState,
  verifyLoginState,
} from "./login-state";
import { signToken, verifyToken, type TokenClaims } from "./signed-token";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const NOW = 1_800_000_000;
const HOST_A = "company1.terraoi.app";
const HOST_B = "company2.terraoi.app";

// The PKCE `code_verifier` is derived from the login state's host and nonce under the server's key and
// is never in the cookie (#625). The state itself is HMAC-signed, host-bound, single-use, and typed
// `login_state` so no other token can pose as the carrier — or be posed as one by it.
describe("the PKCE carrier is the login state and nothing else", () => {
  it("hands back the verifier only for a matching, host-correct state", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const cookieHeader = `${mine.cookie.name}=${mine.cookie.value}`;

    const wrongHost = await verifyLoginState({ cookieHeader, presentedState: mine.nonce, host: HOST_B, secret: SECRET, now: NOW });
    expect(wrongHost).toEqual({ ok: false, reason: "host_mismatch" });

    const wrongState = await verifyLoginState({ cookieHeader, presentedState: "x".repeat(43), host: HOST_A, secret: SECRET, now: NOW });
    expect(wrongState).toEqual({ ok: false, reason: "state_mismatch" });

    const right = await verifyLoginState({ cookieHeader, presentedState: mine.nonce, host: HOST_A, secret: SECRET, now: NOW });
    expect(right.ok).toBe(true);
    if (!right.ok) return;
    expect(right.codeVerifier).toBe(mine.codeVerifier);
  });

  it("a session or CSRF token cannot act as the PKCE carrier, even carrying a pkce claim", async () => {
    const verifier = "verifier-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const cases: TokenClaims[] = [
      { typ: "session", sid: "s", sub: "00000000-0000-4000-8000-0000000000a1", host: HOST_A, pkce: verifier, iat: NOW, exp: NOW + 60 },
      { typ: "csrf", jti: "j", host: HOST_A, pkce: verifier, iat: NOW, exp: NOW + 60 },
    ];
    for (const claims of cases) {
      const token = await signToken(claims, SECRET);
      const check = await verifyLoginState({
        cookieHeader: `__Host-toi_login_state=${token}`,
        presentedState: "whatever",
        host: HOST_A,
        secret: SECRET,
        now: NOW,
      });
      expect(check.ok).toBe(false);
      if (check.ok) return;
      expect(check.reason).toBe("malformed");
    }
  });

  it("a login state with no nonce to derive from is refused instead of passed on empty", async () => {
    const token = await signToken({ typ: "login_state", host: HOST_A, iat: NOW, exp: NOW + 60 }, SECRET);
    const check = await verifyLoginState({
      cookieHeader: `__Host-toi_login_state=${token}`,
      presentedState: "n".repeat(43),
      host: HOST_A,
      secret: SECRET,
      now: NOW,
    });
    expect(check).toEqual({ ok: false, reason: "malformed" });
  });

  it("the state cookie is not a CSRF token, and a CSRF token is not a state cookie", async () => {
    const state = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const asCsrf = await verifyCsrfToken({ token: state.cookie.value, host: HOST_A, secret: SECRET, now: NOW });
    expect(asCsrf).toEqual({ ok: false, reason: "malformed" });

    const csrf = await issueCsrfToken({ host: HOST_A, secret: SECRET, now: NOW });
    const asState = await verifyLoginState({
      cookieHeader: `__Host-toi_login_state=${csrf}`,
      presentedState: "anything-at-all",
      host: HOST_A,
      secret: SECRET,
      now: NOW,
    });
    expect(asState.ok).toBe(false);
  });
});

// #625: the cookie is signed but readable, so a verifier inside it let its holder pair this state with a
// provider sign-in this server never started.
describe("the PKCE verifier is derived on the server and never leaves in the cookie", () => {
  /** The verifier the callback gets for a state with exactly this host and nonce. */
  async function verifierFor(input: { host: string; nonce: string; secret?: string; claims?: TokenClaims }): Promise<string> {
    const secret = input.secret ?? SECRET;
    const token = await signToken({ typ: "login_state", jti: input.nonce, host: input.host, ...input.claims, iat: NOW, exp: NOW + 60 }, secret);
    const check = await verifyLoginState({
      cookieHeader: `__Host-toi_login_state=${token}`,
      presentedState: input.nonce,
      host: input.host,
      secret,
      now: NOW,
    });
    if (!check.ok) throw new Error(`login state refused: ${check.reason}`);
    return check.codeVerifier;
  }
  const NONCE = "n".repeat(43);

  it("the decoded cookie contains no verifier, whichever flow or provider the state is for", async () => {
    for (const kind of [{}, { flow: "recovery" }, { provider: "entra" }] as const) {
      const state = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true, ...kind });
      const claims = await verifyToken(state.cookie.value, SECRET);
      expect(claims).toEqual({ typ: "login_state", jti: state.nonce, host: HOST_A, ...kind, iat: NOW, exp: NOW + LOGIN_STATE_TTL_SECONDS });
      expect(Object.values(claims ?? {})).not.toContain(state.codeVerifier);
      expect(state.cookie.value).not.toContain(state.codeVerifier);
    }
  });

  it("is an HMAC over the purpose label, the host and the nonce, and a valid RFC 7636 verifier", async () => {
    const expected = createHmac("sha256", SECRET)
      .update(JSON.stringify(["terraoi:login-state:pkce-verifier:v1", HOST_A, NONCE]))
      .digest("base64url");
    expect(await verifierFor({ host: HOST_A, nonce: NONCE })).toBe(expected);
    expect(expected).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
  });

  it("a changed nonce, host or key gives a different verifier", async () => {
    const verifiers = [
      await verifierFor({ host: HOST_A, nonce: NONCE }),
      await verifierFor({ host: HOST_A, nonce: "m".repeat(43) }),
      await verifierFor({ host: HOST_B, nonce: NONCE }),
      await verifierFor({ host: HOST_A, nonce: NONCE, secret: `${SECRET}-next` }),
    ];
    expect(new Set(verifiers).size).toBe(verifiers.length);
  });

  it("ignores a `pkce` claim, such as one in a state issued before the deploy", async () => {
    const legacy = "synthetic-verifier-000000000000000000000000000";
    const verifier = await verifierFor({ host: HOST_A, nonce: NONCE, claims: { pkce: legacy } });
    expect(verifier).toBe(await verifierFor({ host: HOST_A, nonce: NONCE }));
  });

  // `IDENTITY_SESSION_KEY` has no previous-key binding, so a rotation ends the sign-ins in progress at
  // the signature check. No verifier is ever derived under a key the state was not signed with.
  it("a state signed with a replaced key is refused before any verifier is derived", async () => {
    const state = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const check = await verifyLoginState({
      cookieHeader: `${state.cookie.name}=${state.cookie.value}`,
      presentedState: state.nonce,
      host: HOST_A,
      secret: `${SECRET}-next`,
      now: NOW,
    });
    expect(check).toEqual({ ok: false, reason: "bad_signature" });
  });
});

// The magic-link callback is a GET the browser makes after the mail provider redirects. The nonce
// in the URL proves nothing on its own: it has to match a host-only cookie this browser was given
// when it asked for the link. That is what stops a captured or forwarded link from signing somebody
// else in, and what makes a callback URL for tenant A fail on tenant B's host (plan §4.2 tests).
describe("createLoginState / verifyLoginState", () => {
  it("issues a nonce and a host-only state cookie, and accepts the matching pair", async () => {
    const state = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    expect(state.nonce).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(state.cookie.name).toBe("__Host-toi_login_state");
    expect(serializeSetCookie(state.cookie)).toContain(`Max-Age=${LOGIN_STATE_TTL_SECONDS}`);
    expect(serializeSetCookie(state.cookie)).not.toMatch(/domain=/i);

    const check = await verifyLoginState({
      cookieHeader: `${state.cookie.name}=${state.cookie.value}`,
      presentedState: state.nonce,
      host: HOST_A,
      secret: SECRET,
      now: NOW,
    });
    expect(check).toEqual({ ok: true, codeVerifier: state.codeVerifier });
    expect(state.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  });

  it("rejects a link whose state parameter does not match this browser's cookie", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const check = await verifyLoginState({
      cookieHeader: `${mine.cookie.name}=${mine.cookie.value}`,
      presentedState: "an-attacker-supplied-nonce-0000000000",
      host: HOST_A,
      secret: SECRET,
      now: NOW,
    });
    expect(check).toEqual({ ok: false, reason: "state_mismatch" });
  });

  it("rejects a link opened in a browser that never asked for it (no state cookie)", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    for (const cookieHeader of [null, "", "theme=dark"]) {
      const check = await verifyLoginState({
        cookieHeader,
        presentedState: mine.nonce,
        host: HOST_A,
        secret: SECRET,
        now: NOW,
      });
      expect(check).toEqual({ ok: false, reason: "missing" });
    }
  });

  // Acceptance item: "a callback URL for tenant A replayed on tenant B's host fails".
  it("rejects tenant A's state cookie and link on tenant B's host", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const check = await verifyLoginState({
      cookieHeader: `${mine.cookie.name}=${mine.cookie.value}`,
      presentedState: mine.nonce,
      host: HOST_B,
      secret: SECRET,
      now: NOW,
    });
    expect(check).toEqual({ ok: false, reason: "host_mismatch" });
  });

  it("rejects a state older than the short login window", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const check = await verifyLoginState({
      cookieHeader: `${mine.cookie.name}=${mine.cookie.value}`,
      presentedState: mine.nonce,
      host: HOST_A,
      secret: SECRET,
      now: NOW + LOGIN_STATE_TTL_SECONDS + 1,
    });
    expect(check).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a tampered state cookie value", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const check = await verifyLoginState({
      cookieHeader: `${mine.cookie.name}=${mine.cookie.value}x`,
      presentedState: mine.nonce,
      host: HOST_A,
      secret: SECRET,
      now: NOW,
    });
    expect(check).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("will not accept a session or CSRF token in the state cookie", async () => {
    for (const claims of [
      { typ: "session", sid: "s", sub: "00000000-0000-4000-8000-0000000000a1", host: HOST_A, iat: NOW, exp: NOW + 60 },
      { typ: "csrf", host: HOST_A, iat: NOW, exp: NOW + 60 },
    ] as TokenClaims[]) {
      const token = await signToken(claims, SECRET);
      const check = await verifyLoginState({
        cookieHeader: `__Host-toi_login_state=${token}`,
        presentedState: "whatever",
        host: HOST_A,
        secret: SECRET,
        now: NOW,
      });
      expect(check.ok).toBe(false);
      if (check.ok) return;
      expect(["malformed", "bad_signature"]).toContain(check.reason);
    }
  });

  it("clears the cookie by name with Max-Age=0, keeping it host-only", async () => {
    const cleared = clearedCookie(LOGIN_STATE_COOKIE_BASE, true);
    expect(serializeSetCookie(cleared)).toBe("__Host-toi_login_state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  });

  it("fails closed without a signing secret", async () => {
    await expect(createLoginState({ host: HOST_A, secret: "", now: NOW, secureTransport: true })).rejects.toThrow();
  });

  // PR #18 N1 lesson: the non-`__Host-` form is environment-bound, not caller-selected.
  it("refuses the unprefixed state cookie outside a development runtime", async () => {
    await expect(
      createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: false }),
    ).rejects.toThrow(/development|secure/i);
    expect(() => clearedCookie(LOGIN_STATE_COOKIE_BASE, false)).toThrow(/development/i);
  });
});
