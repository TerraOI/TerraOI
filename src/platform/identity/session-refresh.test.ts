import { describe, expect, it } from "vitest";

import { cookieName } from "./cookie";
import { SESSION_COOKIE_BASE, issueSession, readLiveSessionTokens, type TokenRefreshProvider } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession, type SupabaseTokens } from "./session-store";

/**
 * #529: every server path that carries the user's identity into Postgres reads the token pair
 * through `readLiveSessionTokens`, which applies ADR-0003 §5 (refresh inside a 60-second skew before
 * `token_expires_at`). Before this, consumers used `readSessionTokens`, which never refreshed, so a
 * session stopped working when its first access token expired (1 h) instead of at its own 8 h expiry.
 */

const USER = "00000000-0000-4000-8000-0000000000a1";
const HOST = "company1.terraoi.app";
const NOW = 1_800_000_000;
const KEYRING = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000000" } };
const cipher = () => createTokenCipher(KEYRING);

function pair(tag: string, expiresAt: number): SupabaseTokens {
  return { accessToken: `synthetic-access-${tag}`, refreshToken: `synthetic-refresh-${tag}`, expiresAt };
}

function memoryStore() {
  const rows = new Map<string, StoredSession>();
  const store: SessionStore & { rows: typeof rows; replaced: number } = {
    rows,
    replaced: 0,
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
      store.replaced += 1;
      const row = rows.get(sessionKey);
      if (!row || row.revokedAt !== null) return false;
      rows.set(sessionKey, { ...row, ...replacement });
      return true;
    },
  };
  return store;
}

async function signedIn(tokens = pair("1", NOW + 3600)) {
  const store = memoryStore();
  const session = await issueSession({
    userId: USER,
    host: HOST,
    now: NOW,
    secureTransport: true,
    store,
    cipher: cipher(),
    tokens,
  });
  const cookieHeader = `${cookieName(SESSION_COOKIE_BASE, true)}=${session.sessionId}`;
  return { store, session, cookieHeader };
}

function counting(answer: (refreshToken: string) => Promise<SupabaseTokens | null>) {
  const seen: string[] = [];
  const provider: TokenRefreshProvider = {
    refresh: async ({ refreshToken }) => {
      seen.push(refreshToken);
      return answer(refreshToken);
    },
  };
  return { provider, seen };
}

describe("readLiveSessionTokens (#529, ADR-0003 §5)", () => {
  it("uses the stored pair without a provider call while the access token is live", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => pair("2", NOW + 7200));
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 600, store, cipher: cipher(), provider });
    expect(result.ok && result.tokens.accessToken).toBe("synthetic-access-1");
    expect(seen).toEqual([]);
  });

  it("an hour in, refreshes and hands the rotated token to the caller", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => pair("2", NOW + 7200));
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 3600, store, cipher: cipher(), provider });
    expect(result.ok && result.tokens.accessToken).toBe("synthetic-access-2");
    expect(seen).toEqual(["synthetic-refresh-1"]);
    expect(store.replaced).toBe(1);
  });

  it("refreshing does not extend the session: an 8-hour-old session is expired however fresh its token", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => pair("2", NOW + 99_999));
    const result = await readLiveSessionTokens({
      cookieHeader,
      host: HOST,
      now: NOW + 8 * 3600 + 1,
      store,
      cipher: cipher(),
      provider,
    });
    expect(result).toEqual({ ok: false, reason: "expired" });
    expect(seen).toEqual([]);
  });

  it("inside the skew, a failed refresh still serves the stored token that has not expired yet", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => null);
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 3570, store, cipher: cipher(), provider });
    expect(result.ok && result.tokens.accessToken).toBe("synthetic-access-1");
    expect(seen).toEqual(["synthetic-refresh-1"]);
  });

  it("a caller that passes no margin does not refresh a token with 5 minutes left (#684)", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => pair("2", NOW + 7200));
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 3300, store, cipher: cipher(), provider });
    expect(result.ok && result.tokens.accessToken).toBe("synthetic-access-1");
    expect(seen).toEqual([]);
  });

  it("a longer margin refreshes earlier, and a failed refresh still serves the stored token (#684)", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => null);
    const args = { cookieHeader, host: HOST, store, cipher: cipher(), provider, skewSeconds: 600 };
    const live = await readLiveSessionTokens({ ...args, now: NOW + 3300 });
    expect(live.ok && live.tokens.accessToken).toBe("synthetic-access-1");
    expect(seen).toEqual(["synthetic-refresh-1"]);
    expect(await readLiveSessionTokens({ ...args, now: NOW + 3600 })).toEqual({ ok: false, reason: "refresh_failed" });
  });

  it("after expiry, a failed refresh is refresh_failed and leaks no token material", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider } = counting(async () => {
      throw new Error("provider said synthetic-refresh-1 is spent");
    });
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 3601, store, cipher: cipher(), provider });
    expect(result).toEqual({ ok: false, reason: "refresh_failed" });
    expect(JSON.stringify(result)).not.toContain("synthetic-");
  });

  it("two concurrent requests holding one refresh token both end with a live token (one rotation lands)", async () => {
    const { store, cookieHeader } = await signedIn();
    // GoTrue with rotation: the first use of a refresh token rotates it. A second use outside
    // `refresh_token_reuse_interval` is refused; this models the strict case, where the loser has to
    // pick up the winner's write-back from the row rather than getting a pair of its own.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let written!: () => void;
    const writtenBack = new Promise<void>((resolve) => (written = resolve));
    const replace = store.replaceTokens;
    store.replaceTokens = async (...args) => {
      const ok = await replace(...args);
      written();
      return ok;
    };
    // Whichever request reaches the provider first wins (decryption is asynchronous, so the order is
    // not fixed). It is held until the other has read the same old row and presented the same token.
    let uses = 0;
    const provider: TokenRefreshProvider = {
      refresh: async () => {
        uses += 1;
        if (uses === 1) {
          await gate;
          return pair("winner", NOW + 7200);
        }
        // The loser presents the already-used token: let the winner write back, then refuse.
        release();
        await writtenBack;
        return null;
      },
    };
    const now = NOW + 3601;
    const args = { cookieHeader, host: HOST, now, store, cipher: cipher(), provider };
    const [a, b] = await Promise.all([readLiveSessionTokens(args), readLiveSessionTokens(args)]);
    expect(a.ok && a.tokens.accessToken).toBe("synthetic-access-winner");
    // The loser re-reads the row after its refusal and is served the winner's pair.
    expect(b.ok && b.tokens.accessToken).toBe("synthetic-access-winner");
    expect(uses).toBe(2);
    expect(store.replaced).toBe(1);
    const row = store.rows.values().next().value as StoredSession;
    expect(await cipher().open(row.refreshCiphertext)).toBe("synthetic-refresh-winner");
  });

  it("a refusal after another request has already rotated serves the rotated pair from the row", async () => {
    const { store, session, cookieHeader } = await signedIn();
    const provider: TokenRefreshProvider = {
      // The other request's write-back lands between this request's row read and its refusal.
      refresh: async () => {
        const row = store.rows.get(session.sessionKey) as StoredSession;
        const fresh = pair("other", NOW + 7200);
        store.rows.set(session.sessionKey, {
          ...row,
          accessCiphertext: await cipher().seal(fresh.accessToken),
          refreshCiphertext: await cipher().seal(fresh.refreshToken),
          tokenExpiresAt: fresh.expiresAt,
        });
        return null;
      },
    };
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 3601, store, cipher: cipher(), provider });
    expect(result.ok && result.tokens.accessToken).toBe("synthetic-access-other");
  });

  it("a revocation that lands during the refresh wins, and the re-read does not resurrect the session", async () => {
    const { store, session, cookieHeader } = await signedIn();
    const provider: TokenRefreshProvider = {
      refresh: async () => {
        const row = store.rows.get(session.sessionKey) as StoredSession;
        store.rows.set(session.sessionKey, { ...row, revokedAt: NOW + 3500 });
        return pair("2", NOW + 7200);
      },
    };
    const result = await readLiveSessionTokens({ cookieHeader, host: HOST, now: NOW + 3590, store, cipher: cipher(), provider });
    expect(result).toEqual({ ok: false, reason: "revoked" });
  });

  it("keeps the session's own guards: another host gets nothing and the provider is not called", async () => {
    const { store, cookieHeader } = await signedIn();
    const { provider, seen } = counting(async () => pair("2", NOW + 7200));
    const result = await readLiveSessionTokens({
      cookieHeader,
      host: "company2.terraoi.app",
      now: NOW + 3600,
      store,
      cipher: cipher(),
      provider,
    });
    expect(result.ok).toBe(false);
    expect(seen).toEqual([]);
  });
});
