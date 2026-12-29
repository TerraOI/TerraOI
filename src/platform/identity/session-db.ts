import postgres from "postgres";
import { z } from "zod";

import type { SessionStore, SessionTokenReplacement, StoredSession } from "./session-store";
import { SESSION_KEY_SHAPE } from "./session-store";
import { SIGNIN_CALL_TIMEOUT_MS } from "./tenancy-data-api";

/**
 * Hyperdrive-backed `SessionStore` (#75 option 1, ADR-0003 amendment).
 *
 * Connects as a login user that is `IN ROLE toi_session_worker`. Calls only the six `toi_identity`
 * functions that role may execute (the five `*_session_v1` and `revoke_user_sessions_v1`, #184) —
 * never `SELECT` on `toi_identity.sessions`. A leaked
 * `SESSION_DB` credential can authenticate, insert, revoke and rotate sessions, but cannot read
 * tenant data and cannot recover token plaintext (ciphertext stays sealed under `SESSION_TOKEN_KEY`).
 *
 * One short-lived client per operation, `prepare: false`, matching the ADR-0002 intake pattern in
 * `src/platform/site/adapters.ts`.
 */

export type SessionDbBinding = { connectionString: string };

/** Narrow surface used by tests: a tagged-template caller that returns rows. */
export type SessionSql = {
  <T extends Record<string, unknown> = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  end(options?: { timeout?: number }): Promise<void>;
};

export type SessionDbDeps = {
  /** Injected in tests; production builds one from `SESSION_DB`. */
  openSql?: () => SessionSql;
  binding?: SessionDbBinding | null;
};

function assertSessionKey(sessionKey: string): void {
  if (typeof sessionKey !== "string" || !SESSION_KEY_SHAPE.test(sessionKey)) {
    throw new Error("session key must be 43 characters of base64url");
  }
}

function toTimestamptz(epochSeconds: number): Date {
  if (!Number.isSafeInteger(epochSeconds)) {
    throw new Error("session timestamps must be safe integers");
  }
  return new Date(epochSeconds * 1000);
}

function fromTimestamptz(value: unknown): number | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return Math.floor(value.getTime() / 1000);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

function openFromBinding(binding: SessionDbBinding): SessionSql {
  return postgres(binding.connectionString, { prepare: false, max: 1 }) as unknown as SessionSql;
}

function resolveOpener(deps: SessionDbDeps): (() => SessionSql) | null {
  if (deps.openSql) return deps.openSql;
  const binding = deps.binding;
  return binding ? () => openFromBinding(binding) : null;
}

/**
 * One short-lived client per operation, closed whatever the operation's outcome. The driver limits only
 * the connecting, so the operation gets the limit of the other sign-in calls. One that fails at the limit
 * may still have been committed, like any lost reply.
 */
function sqlRunner(openSql: () => SessionSql) {
  return async function withSql<T>(run: (sql: SessionSql) => Promise<T>): Promise<T> {
    const sql = openSql();
    let closeSeconds = 5;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // The query will not answer, so closing must not wait for it.
        closeSeconds = 0;
        reject(new Error("session database call timed out"));
      }, SIGNIN_CALL_TIMEOUT_MS);
    });
    try {
      return await Promise.race([run(sql), late]);
    } finally {
      clearTimeout(timer);
      // A close failure must not replace the result: insert_session_v1 may already have committed,
      // and reporting that as a failure would leave a session row the caller never hands out.
      // The error text is not logged (it can carry connection detail).
      try {
        await sql.end({ timeout: closeSeconds });
      } catch {
        console.error("session store client close failed", { step: "end" });
      }
    }
  };
}

/**
 * Builds the store. Returns `null` when the binding is missing — the honest "unavailable" state —
 * rather than a throwing stub. Callers already treat `sessionStore() === null` as "cannot sign in".
 */
export function createSessionStore(deps: SessionDbDeps): SessionStore | null {
  const openSql = resolveOpener(deps);
  if (openSql === null) return null;
  const withSql = sqlRunner(openSql);

  return {
    async insert(input: { sessionKey: string; session: StoredSession }): Promise<void> {
      assertSessionKey(input.sessionKey);
      const { session } = input;
      await withSql(async (sql) => {
        await sql`
          select toi_identity.insert_session_v1(
            ${input.sessionKey},
            ${session.userId}::uuid,
            ${session.host},
            ${toTimestamptz(session.issuedAt)},
            ${toTimestamptz(session.expiresAt)},
            ${session.keyVersion},
            ${session.accessCiphertext},
            ${session.refreshCiphertext},
            ${toTimestamptz(session.tokenExpiresAt)}
          )
        `;
      });
    },

    async find(input: { sessionKey: string; host: string; now: number }): Promise<StoredSession | null> {
      assertSessionKey(input.sessionKey);
      const rows = await withSql(async (sql) =>
        sql<{
          user_id: string;
          session_created_at: Date | string;
          session_expires_at: Date | string;
          key_version: string;
          access_token_ciphertext: string;
          refresh_token_ciphertext: string;
          token_expires_at: Date | string;
        }>`
          select user_id, session_created_at, session_expires_at, key_version,
                 access_token_ciphertext, refresh_token_ciphertext, token_expires_at
            from toi_identity.authenticate_session_v1(
              ${input.sessionKey},
              ${input.host},
              ${toTimestamptz(input.now)}
            )
        `,
      );
      const row = rows[0];
      if (!row) return null;
      const issuedAt = fromTimestamptz(row.session_created_at);
      const expiresAt = fromTimestamptz(row.session_expires_at);
      const tokenExpiresAt = fromTimestamptz(row.token_expires_at);
      if (issuedAt === null || expiresAt === null || tokenExpiresAt === null) return null;
      return {
        userId: row.user_id,
        host: input.host,
        issuedAt,
        expiresAt,
        revokedAt: null,
        keyVersion: row.key_version,
        accessCiphertext: row.access_token_ciphertext,
        refreshCiphertext: row.refresh_token_ciphertext,
        tokenExpiresAt,
      };
    },

    async revoke(sessionKey: string, at: number): Promise<void> {
      assertSessionKey(sessionKey);
      await withSql(async (sql) => {
        await sql`select toi_identity.revoke_session_v1(${sessionKey}, ${toTimestamptz(at)})`;
      });
    },

    async replaceTokens(sessionKey: string, replacement: SessionTokenReplacement, now: number): Promise<boolean> {
      assertSessionKey(sessionKey);
      const rows = await withSql(async (sql) =>
        sql<{ rotated: boolean }>`
          select toi_identity.rotate_session_tokens_v1(
            ${sessionKey},
            ${replacement.keyVersion},
            ${replacement.accessCiphertext},
            ${replacement.refreshCiphertext},
            ${toTimestamptz(replacement.tokenExpiresAt)},
            ${toTimestamptz(now)}
          ) as rotated
        `,
      );
      return rows[0]?.rotated === true;
    },
  };
}

/** The reset revocation port's shape (`SignInCompletionPorts.revokeUserSessions`, unchanged by #182). */
export type UserSessionRevoker = (input: { userId: string; host: string; now: number }) => Promise<boolean>;

/**
 * T-201 (#182, #183, #184): `toi_identity.revoke_user_sessions_v1` over the same `SESSION_DB` carrier.
 * A completed password reset revokes every live session of the user on **every host of the routed
 * host's organisation**; the database resolves host → organisation, so no organisation id is sent.
 * `true` means the revocation ran, including when it revoked nothing (#183). A refused host or any
 * other database error throws, which `completeSignIn` already answers as `unavailable`.
 *
 * Returns `null` without a binding, like `createSessionStore`: the port is then absent, never a stub.
 */
export function createUserSessionRevoker(deps: SessionDbDeps): UserSessionRevoker | null {
  const openSql = resolveOpener(deps);
  if (openSql === null) return null;
  const withSql = sqlRunner(openSql);

  return async ({ userId, host, now }) => {
    if (!z.uuid().safeParse(userId).success) throw new Error("user id must be a uuid");
    const at = toTimestamptz(now);
    const rows = await withSql(async (sql) =>
      sql<{ ran: unknown }>`select toi_identity.revoke_user_sessions_v1(${userId}, ${host}, ${at}) as ran`,
    );
    const ran = rows[0]?.ran;
    if (typeof ran !== "boolean") throw new Error("revoke_user_sessions_v1 returned no boolean");
    return ran;
  };
}
