import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildIdentityPorts, unresolvedSessionStore, unresolvedTenancyStore, type FetchImpl, type IdentityEnv } from "./adapters";
import { createTokenCipher, type TokenCipher } from "./session-store";
import { bytesToBase64Url } from "./signed-token";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
// Synthetic keyrings for the at-rest sealing. The real values are the `SESSION_TOKEN_KEY` (and, during
// a rotation, `SESSION_TOKEN_KEY_PREVIOUS`) Worker secrets; no value like this may ever be committed
// or pasted into an agent chat (AGENTS.md §4.6).
const TOKEN_KEY = "synthetic-session-token-key-not-a-real-key-0000000";
const TOKEN_KEY_V2 = "synthetic-session-token-key-v2-not-a-real-key-000";
const BASE = "https://synthetic.supabase.co";
const ANON = "synthetic-anon-publishable-key";
const SERVICE_ROLE_POISON = "poison-service-role-key-never-used";

type Call = { url: string; init: { method: string; headers: Record<string, string>; body: string } };

function recorder(response: { ok: boolean; status: number; json: () => Promise<unknown> }) {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ...response,
      text: async () => JSON.stringify(await response.json()),
    };
  };
  return { calls, fetchImpl };
}

const env = {
  IDENTITY_SESSION_KEY: SECRET,
  SUPABASE_URL: BASE,
  SUPABASE_ANON_KEY: ANON,
  IDENTITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => ({ success: key.startsWith("key") }) },
  IDENTITY_IP_RATE_LIMITER: { limit: async ({ key }: { key: string }) => ({ success: key.startsWith("key") }) },
  IDENTITY_EMAIL_RATE_LIMITER: { limit: async ({ key }: { key: string }) => ({ success: key.startsWith("key") }) },
};

async function sha256Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToBase64Url(new Uint8Array(digest));
}

const VERIFIER = "synthetic-verifier-AAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Pattern-shaped Supabase material (three base64url segments); never a usable credential. */
function fakeJwt(what: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT","role":"authenticated"}')}.${b64(`{"sub":"00000000-0000-4000-8000-0000000000a1"}`)}.${b64(`synthetic-signature-${what}`)}`;
}

// The only Auth key this repo may use is the publishable/anon one; these tests keep that honest by
// putting a poisoned service-role value in the environment and proving it never reaches a request.
describe("buildIdentityPorts — Supabase magic link (PKCE, anon key only)", () => {
  it("sends the S256 challenge for the verifier this login attempt generated", async () => {
    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => ({}) });
    const ports = buildIdentityPorts(env, { fetchImpl });
    await ports.sendMagicLink({
      email: "owner1@company1.test",
      redirectTo: "https://company1.terraoi.app/auth/callback?state=abc",
      codeVerifier: VERIFIER,
    });
    const call = calls[0] as Call;
    // #528: the passwordless endpoint, with the redirect on the query and PKCE at the top of the body.
    const url = new URL(call.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/auth/v1/otp`);
    expect(url.searchParams.get("redirect_to")).toBe("https://company1.terraoi.app/auth/callback?state=abc");
    expect(call.init.method).toBe("POST");
    const body = JSON.parse(call.init.body) as Record<string, unknown>;
    expect(body).toEqual({
      email: "owner1@company1.test",
      create_user: true,
      code_challenge: await sha256Url(VERIFIER),
      code_challenge_method: "s256",
    });
    expect(body.code_challenge).not.toBe(VERIFIER);
  });

  it("authenticates with the publishable key and never with a service-role key", async () => {
    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => ({}) });
    const poisoned = { ...env, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_POISON } as Partial<IdentityEnv> & Record<string, unknown>;
    const ports = buildIdentityPorts(poisoned as Partial<IdentityEnv>, { fetchImpl });
    await ports.sendMagicLink({ email: "a@b.test", redirectTo: "https://company1.terraoi.app/auth/callback?state=x", codeVerifier: VERIFIER });
    await ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER });
    const wire = JSON.stringify(calls);
    expect(wire).not.toContain(SERVICE_ROLE_POISON);
    expect((calls[0] as Call).init.headers.apikey).toBe(ANON);
    expect((calls[0] as Call).init.headers.authorization).toBe(`Bearer ${ANON}`);
  });

  it("exchanges the code with the verifier from the login-state cookie and keeps the token pair", async () => {
    const user = { id: "00000000-0000-4000-8000-0000000000a1", email: "Owner1@Company1.TEST", email_confirmed_at: "2026-11-05T00:00:00Z" };
    const tokens = {
      // JWT-shaped on purpose: this is the material #37 says must never reach the browser, and the
      // adapter is where it enters the Worker.
      access_token: fakeJwt("access"),
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: fakeJwt("refresh"),
      user,
    };
    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => tokens });
    const ports = buildIdentityPorts(env, { fetchImpl });
    const exchanged = await ports.exchangeLoginCode({ code: "auth-code", state: "state", host: "company1.terraoi.app", codeVerifier: VERIFIER });
    const call = calls[0] as Call;
    expect(call.url).toBe(`${BASE}/auth/v1/token?grant_type=pkce`);
    expect(JSON.parse(call.init.body)).toEqual({ auth_code: "auth-code", code_verifier: VERIFIER });
    // The provider's casing is passed through: canonicalization is the email module's job, once.
    // The pair is part of the result now (#37 option b): an adapter that drops it cannot mint a session.
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) return;
    expect(exchanged.userId).toBe(user.id);
    expect(exchanged.email).toBe(user.email);
    expect(exchanged.emailVerified).toBe(true);
    expect(exchanged.accessToken).toBe(tokens.access_token);
    expect(exchanged.refreshToken).toBe(tokens.refresh_token);
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(exchanged.tokenExpiresAt).toBeGreaterThan(nowSeconds + 3500);
    expect(exchanged.tokenExpiresAt).toBeLessThanOrEqual(nowSeconds + 3600);
  });

  it("an exchange that returns an identity without a usable token pair is one safe refusal", async () => {
    const user = { id: "00000000-0000-4000-8000-0000000000a1", email: "a@b.test", email_confirmed_at: "x" };
    for (const payload of [
      { user },
      { user, access_token: fakeJwt("access") },
      { user, access_token: fakeJwt("access"), refresh_token: "" },
      { user, access_token: fakeJwt("access"), refresh_token: fakeJwt("refresh"), expires_in: 0 },
      { user, access_token: fakeJwt("access"), refresh_token: fakeJwt("refresh"), expires_in: "3600" },
    ]) {
      const ports = buildIdentityPorts(env, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }) });
      expect(await ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER })).toEqual({
        ok: false,
        reason: "invalid_or_expired",
      });
    }
  });

  it("reports an identity the provider did not confirm as unverified", async () => {
    const user = { id: "00000000-0000-4000-8000-0000000000a2", email: "field2@company1.test" };
    const { fetchImpl } = recorder({
      ok: true,
      status: 200,
      json: async () => ({ access_token: fakeJwt("access"), refresh_token: fakeJwt("refresh"), expires_in: 3600, user }),
    });
    const ports = buildIdentityPorts(env, { fetchImpl });
    const exchanged = await ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER });
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) return;
    expect(exchanged.emailVerified).toBe(false);
  });

  it("collapses every exchange failure into one safe reason", async () => {
    const cases: Array<{ ok: boolean; status: number; json: () => Promise<unknown> }> = [
      { ok: false, status: 400, json: async () => ({ error: "invalid grant" }) },
      { ok: false, status: 401, json: async () => ({ error: "code used" }) },
      { ok: true, status: 200, json: async () => { throw new Error("not json"); } },
      { ok: true, status: 200, json: async () => ({}) },
      { ok: true, status: 200, json: async () => ({ user: { id: "root", email: "a@b.test", email_confirmed_at: "x" } }) },
      { ok: true, status: 200, json: async () => ({ user: { id: "00000000-0000-4000-8000-0000000000a1" } }) },
    ];
    for (const response of cases) {
      const ports = buildIdentityPorts(env, { fetchImpl: async () => response });
      expect(await ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER })).toEqual({
        ok: false,
        reason: "invalid_or_expired",
      });
    }
  });

  // #44: a provider that is down or throttling says nothing about the link or the password, so it is a
  // thrown fault (the handlers answer `unavailable`), never "invalid".
  it("a provider fault (5xx, 429) throws from both exchanges instead of blaming the credential", async () => {
    for (const status of [429, 500, 502, 503, 504]) {
      const { fetchImpl } = recorder({ ok: false, status, json: async () => ({ msg: "provider detail" }) });
      const ports = buildIdentityPorts(env, { fetchImpl });
      for (const exchange of [
        ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER }),
        ports.exchangePasswordCredentials({ email: "a@b.test", password: "synthetic-password", host: "company1.terraoi.app" }),
      ]) {
        await expect(exchange, String(status)).rejects.toThrow(new RegExp(`refused with status ${status}$`));
      }
    }
  });

  it("a refused password stays the one credential answer", async () => {
    for (const status of [400, 401, 422]) {
      const { fetchImpl } = recorder({ ok: false, status, json: async () => ({ error: "invalid_grant" }) });
      const ports = buildIdentityPorts(env, { fetchImpl });
      await expect(
        ports.exchangePasswordCredentials({ email: "a@b.test", password: "synthetic-password", host: "company1.terraoi.app" }),
      ).resolves.toEqual({ ok: false, reason: "invalid_or_expired" });
    }
  });

  it("fails closed when the Auth bindings are missing", async () => {
    for (const partial of [{ ...env, SUPABASE_URL: undefined }, { ...env, SUPABASE_ANON_KEY: undefined }, {}]) {
      const { fetchImpl, calls } = recorder({ ok: true, status: 200, json: async () => ({}) });
      const ports = buildIdentityPorts(partial as never, { fetchImpl });
      await expect(ports.sendMagicLink({ email: "a@b.test", redirectTo: "https://x.test", codeVerifier: VERIFIER })).rejects.toThrow(/SUPABASE/);
      await expect(ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER })).rejects.toThrow(/SUPABASE/);
      expect(calls).toHaveLength(0);
    }
  });

  // #385 ruling (FAQ-0027): a privileged key in SUPABASE_ANON_KEY is treated as unbound. Synthetic
  // values only, built here; neither is a real key.
  const privilegedBindings = (): Array<{ what: string; key: string }> => {
    const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    const serviceRoleJwt = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{"role":"service_role","iss":"synthetic"}')}.${b64("synthetic-signature-not-a-real-key")}`;
    return [
      { what: "secret-prefixed key", key: `${["sb", "secret", ""].join("_")}synthetic` },
      { what: "service_role JWT (role in the payload)", key: serviceRoleJwt },
    ];
  };

  it("refuses a privileged binding exactly as a missing one, with zero requests (#385)", async () => {
    const org = "11111111-1111-4111-8111-111111111111";
    for (const { what, key } of privilegedBindings()) {
      const { fetchImpl, calls } = recorder({ ok: true, status: 200, json: async () => ({}) });
      const ports = buildIdentityPorts({ ...env, SUPABASE_ANON_KEY: key }, { fetchImpl });
      const attempts: Array<Promise<unknown>> = [
        // Auth REST (authHeaders): the key would be both apikey and Bearer.
        ports.sendMagicLink({ email: "a@b.test", redirectTo: "https://x.test", codeVerifier: VERIFIER }),
        ports.exchangeLoginCode({ code: "c", state: "s", host: "company1.terraoi.app", codeVerifier: VERIFIER }),
        ports.exchangePasswordCredentials({ email: "a@b.test", password: "synthetic-password", host: "company1.terraoi.app" }),
        ports.sendPasswordRecovery({ email: "a@b.test", redirectTo: "https://x.test", codeVerifier: VERIFIER }),
        // updatePassword: the key would be the apikey beside the user's token.
        ports.updatePassword({ accessToken: "user-access-token", password: "synthetic-password" }),
        // The tenancy builder yields null, so every tenancy read refuses as unbound.
        ports.findHost("company1.terraoi.app"),
        ports.findMembership(org, "user-access-token"),
        ports.policyRevision(org, "user-access-token"),
        ports.currentAccess(org, "user-access-token"),
      ];
      for (const attempt of attempts) {
        const error = await attempt.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error, what).toBeInstanceOf(Error);
        const message = String((error as Error).message);
        expect(message, what).toBe("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
        expect(message, what).not.toContain(key);
      }
      expect(calls, what).toHaveLength(0);
    }
  });

  it("a padded privileged binding is still refused, and a publishable one still goes out (#385)", async () => {
    for (const { what, key } of privilegedBindings()) {
      const { fetchImpl, calls } = recorder({ ok: true, status: 200, json: async () => ({}) });
      const ports = buildIdentityPorts({ ...env, SUPABASE_ANON_KEY: ` ${key}\n` }, { fetchImpl });
      const missingBinding = "SUPABASE_URL and SUPABASE_ANON_KEY bindings are required";
      for (const attempt of [
        ports.sendMagicLink({ email: "a@b.test", redirectTo: "https://x.test", codeVerifier: VERIFIER }),
        ports.updatePassword({ accessToken: "user-access-token", password: "synthetic-password" }),
        ports.findHost("company1.terraoi.app"),
      ]) {
        const error = await attempt.then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error, what).toBeInstanceOf(Error);
        expect((error as Error).message, what).toBe(missingBinding);
        expect((error as Error).message, what).not.toContain(key.trim());
      }
      expect(calls, what).toHaveLength(0);
    }

    // The merged synthetic publishable key is untouched by the check.
    const { fetchImpl, calls } = recorder({ ok: true, status: 200, json: async () => [] });
    const ports = buildIdentityPorts(env, { fetchImpl });
    await ports.sendMagicLink({ email: "a@b.test", redirectTo: "https://x.test", codeVerifier: VERIFIER });
    await expect(ports.updatePassword({ accessToken: "user-access-token", password: "synthetic-password" })).resolves.toBe("updated");
    await expect(ports.findHost("company1.terraoi.app")).resolves.toBeNull();
    expect(calls).toHaveLength(3);
    expect((calls[0] as Call).init.headers.apikey).toBe(ANON);
    expect((calls[0] as Call).init.headers.authorization).toBe(`Bearer ${ANON}`);
    expect((calls[1] as Call).init.headers.apikey).toBe(ANON);
    expect((calls[1] as Call).init.headers.authorization).toBe("Bearer user-access-token");
    expect((calls[2] as Call).url).toBe(`${BASE}/rest/v1/rpc/resolve_tenant_host`);
    expect((calls[2] as Call).init.headers.apikey).toBe(ANON);
  });
});

describe("buildIdentityPorts — limiter, secrets and the #37 seam", () => {
  it("signs the limiter identity with the deployment key and keeps the address out of the key", async () => {
    const ports = buildIdentityPorts(env);
    const a = await ports.rateLimitKey({ host: "company1.terraoi.app", material: "magic-link|user@example.test" });
    const same = await ports.rateLimitKey({ host: "company1.terraoi.app", material: "magic-link|user@example.test" });
    const otherHost = await ports.rateLimitKey({ host: "company2.terraoi.app", material: "magic-link|user@example.test" });
    expect(a).toBe(same);
    expect(a).not.toBe(otherHost);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).not.toContain("@");
    expect(a).not.toContain("example.test");
  });

  it("refuses to rate limit without a limiter binding instead of allowing everything", async () => {
    const ports = buildIdentityPorts({ ...env, IDENTITY_RATE_LIMITER: undefined });
    await expect(ports.allowRequest("key-abc")).rejects.toThrow(/IDENTITY_RATE_LIMITER/);
    const wired = buildIdentityPorts(env);
    expect(await wired.allowRequest("key-abc")).toBe(true);
    expect(await wired.allowRequest("other")).toBe(false);
  });

  it("refuses to rate limit by IP without the IP limiter binding (#547)", async () => {
    const ports = buildIdentityPorts({ ...env, IDENTITY_IP_RATE_LIMITER: undefined });
    await expect(ports.allowIpRequest("key-abc")).rejects.toThrow(/IDENTITY_IP_RATE_LIMITER/);
    const wired = buildIdentityPorts(env);
    expect(await wired.allowIpRequest("key-abc")).toBe(true);
    expect(await wired.allowIpRequest("other")).toBe(false);

    const noTotal = buildIdentityPorts({ ...env, IDENTITY_EMAIL_RATE_LIMITER: undefined });
    await expect(noTotal.allowEmailRequest("key-abc")).rejects.toThrow(/IDENTITY_EMAIL_RATE_LIMITER/);
    expect(await wired.allowEmailRequest("key-abc")).toBe(true);
    expect(await wired.allowEmailRequest("other")).toBe(false);
  });

  it("reports no signing secret when the binding is absent", () => {
    expect(buildIdentityPorts({}).signingSecret()).toBeNull();
    expect(buildIdentityPorts({ IDENTITY_SESSION_KEY: SECRET }).signingSecret()).toBe(SECRET);
  });

  it("unresolvedTenancyStore still refuses (kept for tests); wired ports use the Data API", async () => {
    const store = unresolvedTenancyStore();
    for (const call of [store.findHost("company1.terraoi.app"), store.findMembership("11111111-1111-4111-8111-111111111111", "00000000-0000-4000-8000-0000000000a1"), store.policyRevision("11111111-1111-4111-8111-111111111111")]) {
      await expect(call).rejects.toThrow(/#37/);
    }
  });

  it("currentAccess (D-4, FAQ-0022) goes to current_access_v1 as the user, and refuses with no binding", async () => {
    const { calls, fetchImpl } = recorder({
      ok: true,
      status: 200,
      json: async () => [{ service_keys: ["uav-compliance"], project_ids: [], policy_revision: 5 }],
    });
    const ports = buildIdentityPorts(env, { fetchImpl });
    await expect(ports.currentAccess("11111111-1111-4111-8111-111111111111", "user-access-token")).resolves.toEqual({
      permittedServiceKeys: ["uav-compliance"],
      permittedProjectIds: [],
      policyRevision: 5,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/current_access_v1`);
    expect(calls[0]?.init.headers.authorization).toBe("Bearer user-access-token");

    await expect(buildIdentityPorts({}).currentAccess("11111111-1111-4111-8111-111111111111", "user-access-token")).rejects.toThrow(
      /SUPABASE_URL/,
    );
  });

  it("invite redemption (T-201, #186) goes to redeem_invitation_v1 as the user, and refuses with no binding", async () => {
    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => "redeemed" });
    const ports = buildIdentityPorts(env, { fetchImpl });
    await expect(
      ports.redeemInvitation({ organisationId: "11111111-1111-4111-8111-111111111111", accessToken: "user-access-token", invitationToken: "synthetic-invitation-token" }),
    ).resolves.toBe("redeemed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/redeem_invitation_v1`);
    expect(calls[0]?.init.headers.authorization).toBe("Bearer user-access-token");
    // The tenant and the token: the database reads the caller and the verified address itself.
    expect(calls[0]?.url).not.toContain("synthetic-invitation-token");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      p_organisation_id: "11111111-1111-4111-8111-111111111111",
      p_token: "synthetic-invitation-token",
    });

    await expect(
      buildIdentityPorts({}).redeemInvitation({ organisationId: "11111111-1111-4111-8111-111111111111", accessToken: "user-access-token", invitationToken: "synthetic-invitation-token" }),
    ).rejects.toThrow(/SUPABASE_URL/);
  });

  it("an invite-claim answer outside the closed set is a backend failure", async () => {
    const { fetchImpl } = recorder({ ok: true, status: 200, json: async () => "accepted" });
    const ports = buildIdentityPorts(env, { fetchImpl });
    await expect(
      ports.redeemInvitation({ organisationId: "11111111-1111-4111-8111-111111111111", accessToken: "user-access-token", invitationToken: "synthetic-invitation-token" }),
    ).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

// #75 answered: SESSION_DB Hyperdrive. Unbound → null (honest unavailable). Bound → real store.
describe("buildIdentityPorts — the session store seam (#75) and the SESSION_TOKEN_KEY cipher", () => {
  it("unresolvedSessionStore still refuses every operation (kept for tests)", async () => {
    const store = unresolvedSessionStore();
    await expect(store.find({ sessionKey: "Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2", host: "company1.terraoi.app", now: 1 })).rejects.toThrow(/#75/);
    await expect(
      store.insert({
        sessionKey: "Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2",
        session: {
          userId: "00000000-0000-4000-8000-0000000000a1",
          host: "company1.terraoi.app",
          issuedAt: 1,
          expiresAt: 100,
          revokedAt: null,
          keyVersion: "v1",
          accessCiphertext: "v1.x.y",
          refreshCiphertext: "v1.x.y",
          tokenExpiresAt: 100,
        },
      }),
    ).rejects.toThrow(/#75/);
    await expect(store.revoke("Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2", 1)).rejects.toThrow(/#75/);
    await expect(
      store.replaceTokens(
        "Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2",
        {
          keyVersion: "v1",
          accessCiphertext: "v1.x.y",
          refreshCiphertext: "v1.x.y",
          tokenExpiresAt: 100,
        },
        1,
      ),
    ).rejects.toThrow(/#75/);
  });

  it("a deployment with no SESSION_DB returns null from sessionStore (cannot mint a session)", async () => {
    const ports = buildIdentityPorts(env);
    expect(ports.sessionStore()).toBeNull();
    // This env has no `SESSION_TOKEN_KEY`, which is the point: no cipher either.
    expect(ports.tokenCipher()).toBeNull();
  });

  it("the cipher is a second, named secret: SESSION_TOKEN_KEY, not IDENTITY_SESSION_KEY", () => {
    expect(buildIdentityPorts({}).tokenCipher()).toBeNull();
    expect(buildIdentityPorts({ IDENTITY_SESSION_KEY: SECRET }).tokenCipher()).toBeNull();

    const wired = buildIdentityPorts({ IDENTITY_SESSION_KEY: SECRET, SESSION_TOKEN_KEY: TOKEN_KEY });
    const cipher = wired.tokenCipher();
    expect(cipher).not.toBeNull();
  });

  // #531: the label names the key, not its position, so ending a rotation does not relabel a key.
  function wiredCipher(current: string, previous?: string): TokenCipher {
    const cipher = buildIdentityPorts({ SESSION_TOKEN_KEY: current, SESSION_TOKEN_KEY_PREVIOUS: previous }).tokenCipher();
    if (cipher === null) throw new Error("the synthetic key was refused");
    return cipher;
  }

  it("a value sealed during a rotation still opens after the previous key is removed", async () => {
    const sealed = await wiredCipher(TOKEN_KEY_V2, TOKEN_KEY).seal(fakeJwt("access"));
    expect(await wiredCipher(TOKEN_KEY_V2).open(sealed)).toBe(fakeJwt("access"));
  });

  it("a value sealed with the old key opens during the rotation and not after", async () => {
    const sealed = await wiredCipher(TOKEN_KEY).seal(fakeJwt("access"));
    expect(await wiredCipher(TOKEN_KEY_V2, TOKEN_KEY).open(sealed)).toBe(fakeJwt("access"));
    expect(await wiredCipher(TOKEN_KEY_V2).open(sealed)).toBeNull();
  });

  it("the label follows the key: two keys differ, and a rotation does not change either label", () => {
    const old = wiredCipher(TOKEN_KEY).keyVersion;
    const next = wiredCipher(TOKEN_KEY_V2).keyVersion;
    expect(next).not.toBe(old);
    expect(wiredCipher(TOKEN_KEY_V2, TOKEN_KEY).keyVersion).toBe(next);
    expect(wiredCipher(TOKEN_KEY, TOKEN_KEY_V2).keyVersion).toBe(old);
  });

  // Fixed on purpose: a changed derivation relabels every key, and every open session is signed out.
  it("the label of a known key never changes", () => {
    expect(wiredCipher(TOKEN_KEY).keyVersion).toBe("0962c8f12ed1d362");
  });

  it("the same key bound as both current and previous is one key", async () => {
    const both = wiredCipher(TOKEN_KEY, TOKEN_KEY);
    expect(await wiredCipher(TOKEN_KEY).open(await both.seal(fakeJwt("access")))).toBe(fakeJwt("access"));
  });

  it("the label and the sealed value pass the session table's own checks, and neither holds the key", async () => {
    const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261107024000_session_store.sql"), "utf8");
    const check = (column: string) => {
      const pattern = new RegExp(`check \\(\\s*${column} ~ '([^']+)'`).exec(sql)?.[1];
      if (pattern === undefined) throw new Error(`no check found for ${column}`);
      return new RegExp(pattern);
    };
    const cipher = wiredCipher(TOKEN_KEY_V2, TOKEN_KEY);
    const sealed = await cipher.seal(fakeJwt("access"));
    expect(cipher.keyVersion).toMatch(check("key_version"));
    expect(sealed).toMatch(check("access_token_ciphertext"));
    expect(sealed).toMatch(check("refresh_token_ciphertext"));
    expect(sealed.startsWith(`${cipher.keyVersion}.`)).toBe(true);
    expect(sealed).not.toContain(TOKEN_KEY_V2);
  });

  it("a value sealed under the old positional labels no longer opens, even with the right key bound", async () => {
    for (const label of ["v1", "v2"]) {
      const sealed = await createTokenCipher({ currentVersion: label, keys: { [label]: TOKEN_KEY } }).seal(fakeJwt("access"));
      expect(await wiredCipher(TOKEN_KEY).open(sealed)).toBeNull();
      expect(await wiredCipher(TOKEN_KEY_V2, TOKEN_KEY).open(sealed)).toBeNull();
    }
  });

  it("revokeUserSessions is present iff SESSION_DB is bound (#182-#184)", () => {
    // Absent, not a throwing stub: `POST /auth/password-reset` checks for the port before it sends mail.
    expect(buildIdentityPorts(env).revokeUserSessions).toBeUndefined();
    expect(buildIdentityPorts({}).revokeUserSessions).toBeUndefined();
    // Binding only builds the caller; nothing connects until a reset completes.
    const wired = buildIdentityPorts({ ...env, SESSION_DB: { connectionString: "postgres://worker@hyperdrive.invalid/db" } });
    expect(typeof wired.revokeUserSessions).toBe("function");
  });

  it("allowedEntraIssuers is present iff the Supabase bindings are, and asks about the host as the user (#185)", async () => {
    // Absent, not a throwing stub: `POST /auth/entra` checks for the port before it hands off to Microsoft.
    expect(buildIdentityPorts({}).allowedEntraIssuers).toBeUndefined();
    expect(buildIdentityPorts({ ...env, SUPABASE_ANON_KEY: undefined }).allowedEntraIssuers).toBeUndefined();

    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => [] });
    const ports = buildIdentityPorts(env, { fetchImpl });
    await expect(ports.allowedEntraIssuers?.({ host: "company1.terraoi.app", accessToken: "user-access-token" })).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/entra_allowed_issuers_v1`);
    expect(calls[0]?.init.headers.authorization).toBe("Bearer user-access-token");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ p_host: "company1.terraoi.app" });
  });

  it("a short or blank SESSION_TOKEN_KEY binding is refused, not used", () => {
    for (const value of ["", "short"]) {
      expect(buildIdentityPorts({ SESSION_TOKEN_KEY: value }).tokenCipher()).toBeNull();
    }
  });
});

// #529 (ADR-0003 §5): the refresh grant. Same anon-key-only rule as every other Auth call here.
describe("buildIdentityPorts — token refresh (#529)", () => {
  const NOW = 1_800_000_000;

  it("posts the stored refresh token to the refresh grant with the publishable key only", async () => {
    const answer = { access_token: fakeJwt("access-2"), refresh_token: fakeJwt("refresh-2"), expires_in: 3600, token_type: "bearer" };
    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => answer });
    const poisoned = { ...env, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_POISON } as Partial<IdentityEnv> & Record<string, unknown>;
    const ports = buildIdentityPorts(poisoned as Partial<IdentityEnv>, { fetchImpl });

    const refreshed = await ports.tokenRefresher().refresh({ refreshToken: fakeJwt("refresh-1"), now: NOW });

    expect(calls).toHaveLength(1);
    const call = calls[0] as Call;
    expect(call.url).toBe(`${BASE}/auth/v1/token?grant_type=refresh_token`);
    expect(call.init.method).toBe("POST");
    expect(JSON.parse(call.init.body)).toEqual({ refresh_token: fakeJwt("refresh-1") });
    expect(call.init.headers.apikey).toBe(ANON);
    expect(call.init.headers.authorization).toBe(`Bearer ${ANON}`);
    expect(JSON.stringify(calls)).not.toContain(SERVICE_ROLE_POISON);
    expect(refreshed).toEqual({ accessToken: answer.access_token, refreshToken: answer.refresh_token, expiresAt: NOW + 3600 });
  });

  // #641 rule 1: only a 400 means the provider refused the refresh token.
  it("answers refused for a 400, and carries nothing from the body", async () => {
    const { fetchImpl } = recorder({ ok: false, status: 400, json: async () => ({ error: "invalid_grant", error_description: "synthetic-detail" }) });
    const ports = buildIdentityPorts(env, { fetchImpl });
    expect(await ports.tokenRefresher().refresh({ refreshToken: "synthetic-refresh", now: NOW })).toBe("refused");
  });

  it.each([401, 403, 409, 429, 500, 503])("a %i is a fault (null), not a refusal", async (status) => {
    const { fetchImpl } = recorder({ ok: false, status, json: async () => ({ error: "invalid_grant" }) });
    const ports = buildIdentityPorts(env, { fetchImpl });
    expect(await ports.tokenRefresher().refresh({ refreshToken: "synthetic-refresh", now: NOW })).toBeNull();
  });

  it("a timeout is a fault: the call rejects, and is never a refusal", async () => {
    const fetchImpl: FetchImpl = async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    const ports = buildIdentityPorts(env, { fetchImpl });
    await expect(ports.tokenRefresher().refresh({ refreshToken: "synthetic-refresh", now: NOW })).rejects.toThrow();
  });

  it.each([
    ["a body that is not JSON", { ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("x")) }],
    ["no access token", { ok: true, status: 200, json: async () => ({ refresh_token: "r", expires_in: 3600 }) }],
    ["no refresh token", { ok: true, status: 200, json: async () => ({ access_token: "a", expires_in: 3600 }) }],
    ["a non-positive lifetime", { ok: true, status: 200, json: async () => ({ access_token: "a", refresh_token: "r", expires_in: 0 }) }],
    ["a fractional lifetime", { ok: true, status: 200, json: async () => ({ access_token: "a", refresh_token: "r", expires_in: 1.5 }) }],
  ])("a 200 with %s is a fault (null)", async (_label, response) => {
    const { fetchImpl } = recorder(response);
    const ports = buildIdentityPorts(env, { fetchImpl });
    expect(await ports.tokenRefresher().refresh({ refreshToken: "synthetic-refresh", now: NOW })).toBeNull();
  });

  it.each([
    ["no Supabase URL", { ...env, SUPABASE_URL: undefined }],
    ["no publishable key", { ...env, SUPABASE_ANON_KEY: undefined }],
    ["a service-role key in the publishable binding", { ...env, SUPABASE_ANON_KEY: "sb_secret_synthetic000000000000" }],
  ])("refuses before any request with %s", async (_label, partial) => {
    const { calls, fetchImpl } = recorder({ ok: true, status: 200, json: async () => ({}) });
    const ports = buildIdentityPorts(partial as Partial<IdentityEnv>, { fetchImpl });
    await expect(ports.tokenRefresher().refresh({ refreshToken: "synthetic-refresh", now: NOW })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
