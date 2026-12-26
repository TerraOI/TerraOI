import { describe, expect, it } from "vitest";

import { BROWSER_TOKEN_SHAPE, containsTokenMaterial, providerRedirect, readCappedBody, redirectSameHost, statusOnly } from "./http-response";
import { clearedCookie, serializeSetCookie } from "./cookie";
import { createLoginState } from "./login-state";
import { SESSION_COOKIE_BASE, issueSession } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } };
const NOW = 1_800_000_000;
const HOST = "company1.terraoi.app";
const USER = "00000000-0000-4000-8000-0000000000a1";

/** Pattern-shaped Supabase material — same shape as a real access token, never a real one. */
function fakeJwt(what: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT","role":"authenticated"}')}.${b64(`{"sub":"${USER}"}`)}.${b64(`synthetic-signature-${what}`)}`;
}

function memoryStore(): SessionStore & { rows: Map<string, StoredSession> } {
  const rows = new Map<string, StoredSession>();
  return {
    rows,
    async insert({ sessionKey, session }) {
      rows.set(sessionKey, session);
    },
    async find({ sessionKey }) {
      return rows.get(sessionKey) ?? null;
    },
    async revoke(sessionKey, at) {
      const row = rows.get(sessionKey);
      if (row) rows.set(sessionKey, { ...row, revokedAt: at });
    },
    async replaceTokens(sessionKey, replacement) {
      const row = rows.get(sessionKey);
      if (!row || row.revokedAt !== null) return false;
      rows.set(sessionKey, { ...row, ...replacement });
      return true;
    },
  };
}

// #37's hard condition, turned into a property of the response layer instead of a hope: this module is
// the only way the sign-in endpoints answer, so a Supabase token cannot ride out on a cookie or a
// redirect target even if a future caller forgets. The shape test is deliberately pattern-based
// (`eyJ…`.`eyJ…`.`…`) so it matches a real token and cannot match our own artifacts.
describe("http-response — the sign-in responses cannot carry a Supabase token", () => {
  it("recognises the JWT shape a Supabase access or refresh token has", () => {
    expect(BROWSER_TOKEN_SHAPE.test(fakeJwt("access"))).toBe(true);
    expect(containsTokenMaterial(`set-cookie: x=${fakeJwt("refresh")}; Path=/`)).toBe(true);
  });

  it("does not match the artifacts this app does send", async () => {
    const session = await issueSession({
      userId: USER,
      host: HOST,
      now: NOW,
      secureTransport: true,
      store: memoryStore(),
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: fakeJwt("access"), refreshToken: fakeJwt("refresh"), expiresAt: NOW + 3600 },
    });
    const loginState = await createLoginState({ host: HOST, secret: SECRET, now: NOW, secureTransport: true });
    for (const value of [session.sessionId, session.sessionKey, loginState.cookie.value, serializeSetCookie(clearedCookie(SESSION_COOKIE_BASE, true))]) {
      expect(containsTokenMaterial(value)).toBe(false);
    }
  });

  it("refuses to emit a Set-Cookie whose value is a Supabase JWT", () => {
    expect(() =>
      redirectSameHost(HOST, "/login?outcome=signed_in", [
        { name: "toi_session", value: fakeJwt("access"), maxAge: 100, secure: true, httpOnly: true, sameSite: "Lax" },
      ]),
    ).toThrow(/token/i);
  });

  it("refuses a refresh token in a cookie just as firmly as an access token", () => {
    expect(() =>
      redirectSameHost(HOST, "/login", [
        { name: "toi_refresh", value: fakeJwt("refresh"), maxAge: 100, secure: true, httpOnly: true, sameSite: "Lax" },
      ]),
    ).toThrow(/token/i);
  });

  it("refuses a redirect target that carries token material in its path or query", () => {
    expect(() => redirectSameHost(HOST, `/login?next=${encodeURIComponent(fakeJwt("access"))}`, [])).toThrow(/token/i);
  });

  // The same refusals on the *external* hand-off shape (T-201's Entra start). Both redirect shapes
  // share one guard, and an untested copy is exactly how a line gets dropped from one of them.
  it("refuses a provider hand-off whose target URL carries token material", () => {
    expect(() =>
      providerRedirect(`https://synthetic-project.supabase.co/auth/v1/authorize?state=${encodeURIComponent(fakeJwt("access"))}`, []),
    ).toThrow(/token/i);
  });

  it("refuses a provider hand-off that would set a cookie holding an access token", () => {
    expect(() =>
      providerRedirect("https://synthetic-project.supabase.co/auth/v1/authorize", [
        { name: "toi_session", value: fakeJwt("access"), maxAge: 100, secure: true, httpOnly: true, sameSite: "Lax" },
      ]),
    ).toThrow(/token/i);
  });

  it("sends a clean provider hand-off as 302 with no-store and the login-state cookie attached", async () => {
    const loginState = await createLoginState({ host: HOST, secret: SECRET, now: NOW, secureTransport: true });
    const response = providerRedirect("https://synthetic-project.supabase.co/auth/v1/authorize?code_challenge=synthetic", [loginState.cookie]);
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe("https://synthetic-project.supabase.co/auth/v1/authorize?code_challenge=synthetic");
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/HttpOnly.*Secure.*SameSite=Lax/);
    expect(cookies.join("\n")).not.toMatch(/eyJ[A-Za-z0-9_-]{4,}\.eyJ/);
  });

  it("lets our own opaque session cookie and login-state cookie through", async () => {
    const session = await issueSession({
      userId: USER,
      host: HOST,
      now: NOW,
      secureTransport: true,
      store: memoryStore(),
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: fakeJwt("access"), refreshToken: fakeJwt("refresh"), expiresAt: NOW + 3600 },
    });
    const loginState = await createLoginState({ host: HOST, secret: SECRET, now: NOW, secureTransport: true });
    const response = redirectSameHost(HOST, "/", [session.cookie, loginState.cookie]);
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(containsTokenMaterial(response.headers.getSetCookie().join("\n"))).toBe(false);
  });

  it("a bare status response carries no body and no cookie to leak", async () => {
    const response = statusOnly(403);
    expect(await response.text()).toBe("");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

/**
 * A POST whose body arrives as exactly these chunks. `highWaterMark: 0` keeps the stream from pulling
 * ahead on its own, so `pulls` counts only what the reader asked for, and `cancelled` records whether
 * the reader gave the rest of the body back.
 */
function chunkedRequest(chunks: readonly number[][], headers: Record<string, string> = {}) {
  const probe = { pulls: 0, cancelled: false };
  let next = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        probe.pulls += 1;
        const chunk = chunks[next++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(new Uint8Array(chunk));
      },
      cancel() {
        probe.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(`https://${HOST}/api/synthetic`, { method: "POST", body, headers, duplex: "half" } as RequestInit);
  return { request, probe };
}

const bytes = (text: string) => [...new TextEncoder().encode(text)];

// The shared body cap for every form and JSON endpoint (#400 N3, #401 N2). It is security-relevant twice
// over: it is the only bound on what a caller can make the Worker buffer, and it must not corrupt the
// text it does accept, because the parsers behind it read that text as-is.
describe("readCappedBody — the shared request-body cap", () => {
  it("decodes a three-byte character split across chunks intact, even one byte per chunk", async () => {
    expect(bytes("€")).toEqual([0xe2, 0x82, 0xac]);
    const oneBytePerChunk = chunkedRequest([[0xe2], [0x82], [0xac]]);
    expect(await readCappedBody(oneBytePerChunk.request, 64)).toBe("€");
    const splitMidCharacter = chunkedRequest([[...bytes("a"), 0xe2], [0x82, 0xac, ...bytes("b")]]);
    expect(await readCappedBody(splitMidCharacter.request, 64)).toBe("a€b");
  });

  it("returns an empty string, not null, for a request with no body", async () => {
    const request = new Request(`https://${HOST}/api/synthetic`, { method: "POST" });
    expect(request.body).toBeNull();
    expect(await readCappedBody(request, 64)).toBe("");
  });

  it("accepts a body of exactly `limit` bytes", async () => {
    const { request, probe } = chunkedRequest([bytes("abcd"), bytes("efgh")]);
    expect(await readCappedBody(request, 8)).toBe("abcdefgh");
    expect(probe.cancelled).toBe(false);
  });

  it("accepts a declared content-length equal to the limit", async () => {
    const { request } = chunkedRequest([bytes("abcdefgh")], { "content-length": "8" });
    expect(await readCappedBody(request, 8)).toBe("abcdefgh");
  });

  it("decodes a character cut off at the end of the body to U+FFFD instead of dropping it", async () => {
    const { request } = chunkedRequest([[0x61, 0xe2]]);
    expect(await readCappedBody(request, 64)).toBe("a\ufffd");
  });

  it("refuses limit + 1 bytes and cancels the rest of the stream", async () => {
    const { request, probe } = chunkedRequest([bytes("abcd"), bytes("efghi"), bytes("never-read")]);
    expect(await readCappedBody(request, 8)).toBeNull();
    expect(probe.cancelled).toBe(true);
    expect(probe.pulls).toBe(2);
  });

  it("refuses a declared content-length over the limit before pulling a single chunk", async () => {
    const { request, probe } = chunkedRequest([bytes("abcd")], { "content-length": "9" });
    expect(await readCappedBody(request, 8)).toBeNull();
    expect(probe.pulls).toBe(0);
  });

  it("ignores a non-numeric content-length and falls through to counting the streamed bytes", async () => {
    const small = chunkedRequest([bytes("ok")], { "content-length": "100abc" });
    expect(await readCappedBody(small.request, 8)).toBe("ok");
    const oversize = chunkedRequest([bytes("abcd"), bytes("efghi")], { "content-length": "100abc" });
    expect(await readCappedBody(oversize.request, 8)).toBeNull();
    expect(oversize.probe.cancelled).toBe(true);
  });

  it("counts bytes, not characters", async () => {
    // Three characters, nine bytes: under the limit by character count, over it by byte count.
    const { request } = chunkedRequest([bytes("€€€")]);
    expect(await readCappedBody(request, 8)).toBeNull();
  });
});
