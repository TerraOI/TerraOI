import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSessionStore, createUserSessionRevoker, type SessionSql } from "./session-db";
import type { StoredSession } from "./session-store";
import { SIGNIN_CALL_TIMEOUT_MS } from "./tenancy-data-api";

const KEY = "Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2";
const HOST = "company1.terraoi.app";
const NOW = 1_730_980_800;
const USER = "00000000-0000-4000-8000-0000000000a1";

function session(overrides: Partial<StoredSession> = {}): StoredSession {
  return {
    userId: USER,
    host: HOST,
    issuedAt: NOW,
    expiresAt: NOW + 8 * 60 * 60,
    revokedAt: null,
    keyVersion: "v1",
    accessCiphertext: "v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    refreshCiphertext: "v1.CCCCCCCCCCCCCCCC.DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
    tokenExpiresAt: NOW + 3600,
    ...overrides,
  };
}

type Call = { sql: string; values: unknown[] };

function recordingSql(handler: (call: Call) => Promise<Record<string, unknown>[]>): {
  sql: SessionSql;
  calls: Call[];
} {
  const calls: Call[] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, index) => acc + part + (index < values.length ? `$${index + 1}` : ""), "");
    const call = { sql: text.replace(/\s+/g, " ").trim(), values };
    calls.push(call);
    return handler(call);
  }) as SessionSql;
  sql.end = async () => undefined;
  return { sql, calls };
}

describe("createSessionStore — #75 Hyperdrive carrier", () => {
  it("returns null when SESSION_DB is not bound (honest unavailable, not a throwing stub)", () => {
    expect(createSessionStore({})).toBeNull();
    expect(createSessionStore({ binding: null })).toBeNull();
  });

  it("insert calls insert_session_v1 with the sealed pair and never concatenates values into SQL text", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const store = createSessionStore({ openSql: () => sql });
    expect(store).not.toBeNull();
    const row = session();
    await store!.insert({ sessionKey: KEY, session: row });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("toi_identity.insert_session_v1");
    expect(calls[0]?.sql).not.toContain(KEY);
    expect(calls[0]?.values[0]).toBe(KEY);
    expect(calls[0]?.values[1]).toBe(USER);
    expect(calls[0]?.values[2]).toBe(HOST);
  });

  it("find maps authenticate_session_v1 rows and returns null when the function returns nothing", async () => {
    const row = session();
    const { sql } = recordingSql(async () => [
      {
        user_id: row.userId,
        session_created_at: new Date(row.issuedAt * 1000),
        session_expires_at: new Date(row.expiresAt * 1000),
        key_version: row.keyVersion,
        access_token_ciphertext: row.accessCiphertext,
        refresh_token_ciphertext: row.refreshCiphertext,
        token_expires_at: new Date(row.tokenExpiresAt * 1000),
      },
    ]);
    const store = createSessionStore({ openSql: () => sql })!;
    const found = await store.find({ sessionKey: KEY, host: HOST, now: NOW });
    expect(found).toEqual({ ...row, host: HOST, revokedAt: null });

    const empty = recordingSql(async () => []);
    const miss = createSessionStore({ openSql: () => empty.sql })!;
    expect(await miss.find({ sessionKey: KEY, host: HOST, now: NOW })).toBeNull();
  });

  it("revoke and replaceTokens call the matching RPCs with the Worker clock", async () => {
    const { sql, calls } = recordingSql(async (call) => {
      if (call.sql.includes("rotate_session_tokens_v1")) return [{ rotated: true }];
      return [];
    });
    const store = createSessionStore({ openSql: () => sql })!;
    await store.revoke(KEY, NOW + 10);
    const rotated = await store.replaceTokens(
      KEY,
      {
        keyVersion: "v1",
        accessCiphertext: "v1.a.b",
        refreshCiphertext: "v1.c.d",
        tokenExpiresAt: NOW + 7200,
      },
      NOW + 10,
    );
    expect(rotated).toBe(true);
    expect(calls[0]?.sql).toContain("toi_identity.revoke_session_v1");
    expect(calls[1]?.sql).toContain("toi_identity.rotate_session_tokens_v1");
  });

  it("refuses a malformed session key before dialling the database", async () => {
    let opened = 0;
    const store = createSessionStore({
      openSql: () => {
        opened += 1;
        throw new Error("should not open");
      },
    })!;
    await expect(store.find({ sessionKey: "short", host: HOST, now: NOW })).rejects.toThrow(/session key/);
    await expect(store.revoke("not-a-key", NOW)).rejects.toThrow(/session key/);
    expect(opened).toBe(0);
  });

  // Follow-up to #357 N3: a failure to close the client must not replace the operation's result.
  describe("a failure to close the client", () => {
    function closeFails(sql: SessionSql): void {
      sql.end = async () => {
        throw new Error("socket closed");
      };
    }

    it("does not turn a committed insert_session_v1 into a failure", async () => {
      const { sql, calls } = recordingSql(async () => []);
      closeFails(sql);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const store = createSessionStore({ openSql: () => sql })!;
        await expect(store.insert({ sessionKey: KEY, session: session() })).resolves.toBeUndefined();
        expect(calls).toHaveLength(1);
        expect(errors).toHaveBeenCalledTimes(1);
        // The close error's text is not logged (it can carry connection detail).
        expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
      } finally {
        errors.mockRestore();
      }
    });

    it("still returns the authenticate_session_v1 read", async () => {
      const row = session();
      const { sql } = recordingSql(async () => [
        {
          user_id: row.userId,
          session_created_at: new Date(row.issuedAt * 1000),
          session_expires_at: new Date(row.expiresAt * 1000),
          key_version: row.keyVersion,
          access_token_ciphertext: row.accessCiphertext,
          refresh_token_ciphertext: row.refreshCiphertext,
          token_expires_at: new Date(row.tokenExpiresAt * 1000),
        },
      ]);
      closeFails(sql);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const store = createSessionStore({ openSql: () => sql })!;
        expect(await store.find({ sessionKey: KEY, host: HOST, now: NOW })).toEqual({ ...row, revokedAt: null });
      } finally {
        errors.mockRestore();
      }
    });

    it("does not replace the operation's own error", async () => {
      const { sql } = recordingSql(async () => {
        throw new Error("insert_session_v1: duplicate session key");
      });
      closeFails(sql);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const store = createSessionStore({ openSql: () => sql })!;
        await expect(store.insert({ sessionKey: KEY, session: session() })).rejects.toThrow(
          "insert_session_v1: duplicate session key",
        );
        expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
      } finally {
        errors.mockRestore();
      }
    });
  });
});

// T-201 (#182, #183, #184): the reset revocation over the same carrier. Organisation-wide: the host
// selects the organisation inside `revoke_user_sessions_v1`, and `true` means the revocation ran.
describe("createUserSessionRevoker — revoke_user_sessions_v1 over SESSION_DB", () => {
  it("returns null when SESSION_DB is not bound (the port stays absent, not stubbed)", () => {
    expect(createUserSessionRevoker({})).toBeNull();
    expect(createUserSessionRevoker({ binding: null })).toBeNull();
  });

  it("sends exactly one call with the user, the routed host and the Worker clock as parameters", async () => {
    const { sql, calls } = recordingSql(async () => [{ ran: true }]);
    const revoke = createUserSessionRevoker({ openSql: () => sql })!;
    expect(await revoke({ userId: USER, host: HOST, now: NOW })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toBe("select toi_identity.revoke_user_sessions_v1($1, $2, $3) as ran");
    expect(calls[0]?.values).toEqual([USER, HOST, new Date(NOW * 1000)]);
  });

  it("passes false through as false (#183: only the database says whether it ran)", async () => {
    const { sql } = recordingSql(async () => [{ ran: false }]);
    const revoke = createUserSessionRevoker({ openSql: () => sql })!;
    expect(await revoke({ userId: USER, host: HOST, now: NOW })).toBe(false);
  });

  it("throws on anything that is not a boolean, rather than guessing a meaning", async () => {
    for (const rows of [[], [{ ran: null }], [{ ran: "true" }], [{ ran: 1 }], [{}]]) {
      const { sql } = recordingSql(async () => rows as Record<string, unknown>[]);
      const revoke = createUserSessionRevoker({ openSql: () => sql })!;
      await expect(revoke({ userId: USER, host: HOST, now: NOW })).rejects.toThrow(/revoke_user_sessions_v1/);
    }
  });

  it("refuses a user id that is not a uuid, and an unsafe clock, before dialling the database", async () => {
    let opened = 0;
    const revoke = createUserSessionRevoker({
      openSql: () => {
        opened += 1;
        throw new Error("should not open");
      },
    })!;
    await expect(revoke({ userId: "owner1", host: HOST, now: NOW })).rejects.toThrow(/uuid/);
    await expect(revoke({ userId: USER, host: HOST, now: Number.NaN })).rejects.toThrow(/safe integers/);
    expect(opened).toBe(0);
  });

  it("propagates a database error and still closes the client", async () => {
    let closed = 0;
    const { sql } = recordingSql(async () => {
      throw new Error("P0002: host does not resolve to an active organisation");
    });
    sql.end = async () => {
      closed += 1;
    };
    const revoke = createUserSessionRevoker({ openSql: () => sql })!;
    await expect(revoke({ userId: USER, host: HOST, now: NOW })).rejects.toThrow(/P0002/);
    expect(closed).toBe(1);
  });
});

describe("a session database that connects and then never answers", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function silentSql() {
    const { sql } = recordingSql(() => new Promise<never>(() => undefined));
    const end = vi.fn(async () => undefined);
    sql.end = end;
    return { sql, end };
  }

  it.each([
    ["find", (sql: SessionSql) => createSessionStore({ openSql: () => sql })!.find({ sessionKey: KEY, host: HOST, now: NOW })],
    ["insert", (sql: SessionSql) => createSessionStore({ openSql: () => sql })!.insert({ sessionKey: KEY, session: session() })],
    ["revoke", (sql: SessionSql) => createSessionStore({ openSql: () => sql })!.revoke(KEY, NOW)],
    [
      "replaceTokens",
      (sql: SessionSql) => {
        const { keyVersion, accessCiphertext, refreshCiphertext, tokenExpiresAt } = session();
        return createSessionStore({ openSql: () => sql })!.replaceTokens(
          KEY,
          { keyVersion, accessCiphertext, refreshCiphertext, tokenExpiresAt },
          NOW,
        );
      },
    ],
    [
      "revoke_user_sessions_v1",
      (sql: SessionSql) => createUserSessionRevoker({ openSql: () => sql })!({ userId: USER, host: HOST, now: NOW }),
    ],
  ])("%s fails at the limit and drops the connection without waiting for the query", async (_name, call) => {
    const { sql, end } = silentSql();
    let outcome = "waiting";
    void call(sql).then(
      () => (outcome = "answered"),
      (error: Error) => (outcome = error.message),
    );
    await vi.advanceTimersByTimeAsync(SIGNIN_CALL_TIMEOUT_MS - 1);
    expect(outcome).toBe("waiting");
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe("session database call timed out");
    expect(end.mock.calls).toEqual([[{ timeout: 0 }]]);
  });

  it("a slow answer inside the limit is still used, and leaves no timer behind", async () => {
    const { sql } = recordingSql(
      () => new Promise((resolve) => setTimeout(() => resolve([{ ran: true }]), SIGNIN_CALL_TIMEOUT_MS - 1)),
    );
    const end = vi.fn(async () => undefined);
    sql.end = end;
    const ran = createUserSessionRevoker({ openSql: () => sql })!({ userId: USER, host: HOST, now: NOW });
    await vi.advanceTimersByTimeAsync(SIGNIN_CALL_TIMEOUT_MS - 1);
    expect(await ran).toBe(true);
    expect(end.mock.calls).toEqual([[{ timeout: 5 }]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
