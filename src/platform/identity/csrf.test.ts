import { describe, expect, it } from "vitest";

import { CSRF_FIELD_NAME, issueCsrfToken, issueSessionCsrfToken, verifyCsrfToken, verifySessionCsrfToken } from "./csrf";
import { SESSION_TTL_SECONDS } from "./session";
import { signToken, type TokenClaims } from "./signed-token";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const NOW = 1_800_000_000;
const HOST = "company1.terraoi.app";

// Plan §4.2: "SameSite alone is insufficient protection against sibling subdomains; require exact
// Origin validation and CSRF protection for state-changing endpoints." The token is server-issued,
// signed with a key the browser cannot read, and bound to the host that issued it.
describe("issueCsrfToken / verifyCsrfToken", () => {
  it("accepts a token issued for this host", async () => {
    const token = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    expect(await verifyCsrfToken({ token, host: HOST, secret: SECRET, now: NOW })).toEqual({ ok: true });
  });

  it("names the form field the login form must post", () => {
    expect(CSRF_FIELD_NAME).toBe("csrf_token");
  });

  it("rejects a missing or empty token", async () => {
    for (const token of ["", null, undefined]) {
      expect(await verifyCsrfToken({ token: token as string | null, host: HOST, secret: SECRET, now: NOW })).toEqual({
        ok: false,
        reason: "missing",
      });
    }
  });

  it("rejects a token the server never signed", async () => {
    expect(await verifyCsrfToken({ token: "not-a-token", host: HOST, secret: SECRET, now: NOW })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  // A company1 login page must not be usable to make a state-changing request on company2.
  it("rejects a valid company1 token on company2", async () => {
    const token = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    expect(await verifyCsrfToken({ token, host: "company2.terraoi.app", secret: SECRET, now: NOW })).toEqual({
      ok: false,
      reason: "host_mismatch",
    });
  });

  it("rejects an expired token", async () => {
    const token = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    const read = await verifyCsrfToken({ token, host: HOST, secret: SECRET, now: NOW + 3_600 });
    expect(read).toEqual({ ok: false, reason: "expired" });
  });

  it("will not accept a session or login-state token in its place", async () => {
    for (const claims of [
      { typ: "session", sid: "s", sub: "00000000-0000-4000-8000-0000000000a1", host: HOST, iat: NOW, exp: NOW + 60 },
      { typ: "login_state", jti: "n", host: HOST, iat: NOW, exp: NOW + 60 },
    ] as TokenClaims[]) {
      const token = await signToken(claims, SECRET);
      expect(await verifyCsrfToken({ token, host: HOST, secret: SECRET, now: NOW })).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });

  it("fails closed without a signing secret", async () => {
    await expect(issueCsrfToken({ host: HOST, secret: "", now: NOW })).rejects.toThrow();
    expect(await verifyCsrfToken({ token: "x.y", host: HOST, secret: "", now: NOW })).toEqual({
      ok: false,
      reason: "missing",
    });
  });
});

// #551: on signed-in pages the token lasts as long as a session and belongs to one session.
describe("issueSessionCsrfToken / verifySessionCsrfToken", () => {
  const cookieFor = (letter: string) => `__Host-toi_session=${letter.repeat(43)}`;
  const MINE = cookieFor("a");
  const issue = async (overrides: Partial<Parameters<typeof issueSessionCsrfToken>[0]> = {}) =>
    (await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader: MINE, ...overrides })) as string;
  const verify = (token: string | null, overrides: Partial<Parameters<typeof verifySessionCsrfToken>[0]> = {}) =>
    verifySessionCsrfToken({ token, host: HOST, secret: SECRET, now: NOW, cookieHeader: MINE, ...overrides });

  it("works for its own session until the session's full lifetime has passed", async () => {
    const token = await issue();
    expect(await verify(token)).toEqual({ ok: true });
    expect(await verify(token, { now: NOW + 31 * 60 })).toEqual({ ok: true });
    expect(await verify(token, { now: NOW + SESSION_TTL_SECONDS - 1 })).toEqual({ ok: true });
    expect(await verify(token, { now: NOW + SESSION_TTL_SECONDS })).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses another session's token, and says so even when it has also expired", async () => {
    const token = await issue({ cookieHeader: cookieFor("b") });
    expect(await verify(token)).toEqual({ ok: false, reason: "session_mismatch" });
    expect(await verify(token, { now: NOW + SESSION_TTL_SECONDS })).toEqual({ ok: false, reason: "session_mismatch" });
  });

  it("refuses a sign-in page token, and the sign-in check refuses a session token", async () => {
    expect(await verify(await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW }))).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyCsrfToken({ token: await issue(), host: HOST, secret: SECRET, now: NOW })).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses a missing, forged or other-host token before it looks at the session", async () => {
    for (const cookieHeader of [MINE, null]) {
      expect(await verify(null, { cookieHeader })).toEqual({ ok: false, reason: "missing" });
      expect(await verify("forged", { cookieHeader })).toEqual({ ok: false, reason: "bad_signature" });
      expect(await verify(await issue({ host: "company2.terraoi.app" }), { cookieHeader })).toEqual({ ok: false, reason: "host_mismatch" });
    }
  });

  it("refuses a signed token of this type that names no session", async () => {
    const token = await signToken({ typ: "csrf_session", jti: "n", host: HOST, iat: NOW, exp: NOW + 60 }, SECRET);
    expect(await verify(token)).toEqual({ ok: false, reason: "malformed" });
  });

  it("issues nothing, and accepts nothing, without a well-formed session cookie", async () => {
    const token = await issue();
    for (const cookieHeader of [null, "", "other=1", "__Host-toi_session=", "__Host-toi_session=not-an-id", `toi_session=${"a".repeat(43)}`]) {
      expect(await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader })).toBeNull();
      expect(await verify(token, { cookieHeader })).toEqual({ ok: false, reason: "no_session" });
    }
  });

  it("does not carry the session id", async () => {
    const [payload = ""] = (await issue()).split(".");
    expect(Buffer.from(payload, "base64url").toString()).not.toContain("a".repeat(43));
  });

  it("fails closed without a signing secret", async () => {
    await expect(issue({ secret: "" })).rejects.toThrow();
    expect(await verify("x.y", { secret: "" })).toEqual({ ok: false, reason: "missing" });
  });
});
