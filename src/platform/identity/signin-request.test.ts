import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "@/platform/tenancy/resolve-tenant-context";

import { completeMagicLink, type MagicLinkCallbackPorts } from "./complete-magic-link";
import { issueCsrfToken } from "./csrf";
import { handleEntraSignInRequest, type EntraStartPorts } from "./entra-linking";
import { createLoginState } from "./login-state";
import { handlePasswordResetRequest, type PasswordResetPorts } from "./password-reset";
import { handlePasswordSignIn, type PasswordSignInPorts } from "./password-signin";
import { handleMagicLinkRequest, type MagicLinkRequestPorts } from "./request-magic-link";
import { buildSetPasswordView, handleSetPassword, SET_PASSWORD_PATH, type SetPasswordPorts } from "./set-password";
import { handleSignOut, type SignOutPorts } from "./sign-out";
import { createTokenCipher } from "./session-store";
import { brokenOff } from "./request-fixtures";
import { limitMaterial } from "./signin-request";

/**
 * #181 B2: address-less Entra starts must not share HMAC(host|"invalid-address") with malformed
 * magic-link / password / reset posts. Per-method material (N4) keeps those budgets separate too.
 */

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const NOW = 1_800_000_000;
const HOST = "company1.terraoi.app";
const C1 = "11111111-1111-4111-8111-111111111111";
const BASE = "https://synthetic-project.supabase.co";
const CLIENT_IP = "203.0.113.77";

describe("limitMaterial", () => {
  it("scopes address-bearing methods by method|email|ip and Entra by entra-start|ip", () => {
    const req = new Request(`https://${HOST}/auth/entra`, {
      headers: { "cf-connecting-ip": CLIENT_IP },
    });
    expect(limitMaterial("magic-link", "owner1@company1.test", req)).toBe(`magic-link|owner1@company1.test|${CLIENT_IP}`);
    expect(limitMaterial("magic-link", null, req)).toBe(`magic-link|invalid-address|${CLIENT_IP}`);
    expect(limitMaterial("password", null, req)).toBe(`password|invalid-address|${CLIENT_IP}`);
    expect(limitMaterial("password-reset", null, req)).toBe(`password-reset|invalid-address|${CLIENT_IP}`);
    expect(limitMaterial("entra-start", null, req)).toBe(`entra-start|${CLIENT_IP}`);
    expect(limitMaterial("entra-start", "ignored@example.test", req)).toBe(`entra-start|${CLIENT_IP}`);
  });

  it("uses a missing-ip sentinel when CF-Connecting-IP is absent, not invalid-address", () => {
    const req = new Request(`https://${HOST}/auth/entra`);
    expect(limitMaterial("entra-start", null, req)).toBe("entra-start|missing-ip");
  });
});

describe("IPv6 clients are grouped by /64 in IP-based limiter material (#547)", () => {
  const material = (ip: string) =>
    limitMaterial("entra-start", null, new Request(`https://${HOST}/auth/entra`, { headers: { "cf-connecting-ip": ip } }));

  it.each([
    ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["203.0.113.10", "203.0.113.10"],
    // An IPv4 client written as IPv6 is still one IPv4 client, not a share of ::/64.
    ["::ffff:203.0.113.10", "203.0.113.10"],
    ["not:an:address", "not:an:address"],
  ])("%s is keyed as %s", (ip, key) => {
    expect(material(ip)).toBe(`entra-start|${key}`);
  });
});

describe("malformed magic-link posts do not spend the Entra budget (B2)", () => {
  it("records distinct limiter material for a flood of bad addresses vs an Entra start", async () => {
    const limiterKeys: Array<{ host: string; material: string }> = [];
    const spent = new Set<string>();

    const activeHost: HostRecord = { organisationId: C1, organisationStatus: "active" };
    const shared = {
      now: () => NOW,
      signingSecret: () => SECRET,
      findHost: async (host: string): Promise<HostRecord | null> =>
        host === HOST ? activeHost : null,
      rateLimitKey: async (input: { host: string; material: string }) => {
        limiterKeys.push(input);
        return `${input.host}|${input.material}`;
      },
      allowIpRequest: async () => true,
      allowEmailRequest: async () => true,
      allowRequest: async (key: string) => {
        // One allowance per distinct key: a shared bucket would make the Entra start fail after the
        // malformed flood; separate material keeps Entra's key unused until it runs.
        if (spent.has(key)) return false;
        spent.add(key);
        return true;
      },
    };

    const magicPorts: MagicLinkRequestPorts = {
      ...shared,
      sendMagicLink: async () => {
        throw new Error("must not dial for a malformed address");
      },
    };

    for (let i = 0; i < 5; i += 1) {
      const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
      const response = await handleMagicLinkRequest({
        request: new Request(`https://${HOST}/auth/magic-link`, {
          method: "POST",
          headers: {
            origin: `https://${HOST}`,
            "content-type": "application/x-www-form-urlencoded",
            "cf-connecting-ip": CLIENT_IP,
          },
          body: new URLSearchParams({ csrf_token: csrf, email: "not-an-address" }).toString(),
        }),
        ports: magicPorts,
      });
      // First malformed post spends magic-link|invalid-address|<ip>; later ones are rate-limited on that
      // bucket alone — Entra's key is still free.
      if (i === 0) {
        expect(response.status).toBe(303);
        expect(new URL(response.headers.get("location") as string).searchParams.get("outcome")).toBe("link_sent");
      } else {
        expect(new URL(response.headers.get("location") as string).searchParams.get("outcome")).toBe("rate_limited");
      }
    }

    const emailKeys = limiterKeys.filter((entry) => entry.material.startsWith("magic-link|"));
    expect(emailKeys.every((entry) => entry.material === `magic-link|invalid-address|${CLIENT_IP}`)).toBe(true);
    expect(limiterKeys.some((entry) => entry.material === `signin-ip|${CLIENT_IP}`)).toBe(true);
    // No usable address: the all-addresses key falls back to the client, never to one shared bucket.
    expect(limiterKeys.some((entry) => entry.material === `signin-no-email|${CLIENT_IP}`)).toBe(true);
    expect(emailKeys.length).toBeGreaterThan(0);
    expect(limiterKeys.some((entry) => entry.material.startsWith("entra-start|"))).toBe(false);

    const entraPorts: EntraStartPorts = {
      ...shared,
      supabaseBaseUrl: () => BASE,
      allowedEntraIssuers: async () => ["6f1e0000-0000-4000-8000-0000000000aa"],
    };
    const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    const entra = await handleEntraSignInRequest({
      request: new Request(`https://${HOST}/auth/entra`, {
        method: "POST",
        headers: {
          origin: `https://${HOST}`,
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": CLIENT_IP,
        },
        body: new URLSearchParams({ csrf_token: csrf }).toString(),
      }),
      ports: entraPorts,
    });

    expect(entra.status).toBe(302);
    expect(entra.headers.get("location")).toContain("/auth/v1/authorize");
    expect(limiterKeys.some((entry) => entry.material === `entra-start|${CLIENT_IP}`)).toBe(true);
  });
});

/**
 * T-102 (ports dc71121, AUD-001, by wyuinline): on a partial deploy the real adapters throw — no
 * `SUPABASE_URL`/`SUPABASE_ANON_KEY` makes `findHost` throw, no `IDENTITY_RATE_LIMITER` makes
 * `allowRequest` throw (adapters.ts). Every endpoint on the shared chain must answer that the way it
 * answers a missing signing secret: the generic "unavailable" redirect, no cookie, no provider call.
 * A thrown limiter must never read as "rate_limited" either: that would be a false answer about the
 * address, and a 500 would leak the binding name to whatever renders the error.
 */
describe("unbound bindings fail closed on every guarded sign-in endpoint (T-102, AUD-001)", () => {
  const BINDING_ERROR = "SUPABASE_URL and SUPABASE_ANON_KEY bindings are required";
  const LIMITER_ERROR = "IDENTITY_RATE_LIMITER binding missing";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Broken = "findHost" | "rateLimitKey" | "allowRequest";

  function guardPorts(broken: Broken, dialed: string[]) {
    const activeHost: HostRecord = { organisationId: C1, organisationStatus: "active" };
    return {
      now: () => NOW,
      signingSecret: () => SECRET,
      findHost: async (host: string): Promise<HostRecord | null> => {
        if (broken === "findHost") throw new Error(BINDING_ERROR);
        return host === HOST ? activeHost : null;
      },
      rateLimitKey: async (input: { host: string; material: string }) => {
        if (broken === "rateLimitKey") throw new Error(LIMITER_ERROR);
        return `${input.host}|${input.material}`;
      },
      allowIpRequest: async () => true,
      allowEmailRequest: async () => true,
      allowRequest: async () => {
        if (broken === "allowRequest") throw new Error(LIMITER_ERROR);
        return true;
      },
      // Anything past the guards counts as a provider or database call; none may happen.
      dial: (what: string) => {
        dialed.push(what);
      },
    };
  }

  const endpoints: Array<{
    name: string;
    path: string;
    fields: Record<string, string>;
    run: (request: Request, broken: Broken, dialed: string[]) => Promise<Response>;
  }> = [
    {
      name: "magic-link",
      path: "/auth/magic-link",
      fields: { email: "owner1@company1.test" },
      run: (request, broken, dialed) => {
        const base = guardPorts(broken, dialed);
        const ports: MagicLinkRequestPorts = {
          ...base,
          sendMagicLink: async () => {
            base.dial("sendMagicLink");
            return "accepted";
          },
        };
        return handleMagicLinkRequest({ request, ports });
      },
    },
    {
      name: "password",
      path: "/auth/password",
      fields: { email: "owner1@company1.test", password: "synthetic-password-0000" },
      run: (request, broken, dialed) => {
        const base = guardPorts(broken, dialed);
        const ports: PasswordSignInPorts = {
          ...base,
          sessionStore: () => null,
          tokenCipher: () => null,
          findMembership: async () => {
            base.dial("findMembership");
            return null;
          },
          redeemInvitation: async () => {
            base.dial("redeemInvitation");
            return "not_found";
          },
          exchangePasswordCredentials: async () => {
            base.dial("exchangePasswordCredentials");
            return { ok: false, reason: "invalid_or_expired" };
          },
        };
        return handlePasswordSignIn({ request, ports });
      },
    },
    {
      name: "password-reset",
      path: "/auth/password-reset",
      fields: { email: "owner1@company1.test" },
      run: (request, broken, dialed) => {
        const base = guardPorts(broken, dialed);
        const ports: PasswordResetPorts = {
          ...base,
          revokeUserSessions: async () => {
            base.dial("revokeUserSessions");
            return true;
          },
          sendPasswordRecovery: async () => {
            base.dial("sendPasswordRecovery");
            return "accepted";
          },
        };
        return handlePasswordResetRequest({ request, ports });
      },
    },
    {
      name: "entra-start",
      path: "/auth/entra",
      fields: {},
      run: (request, broken, dialed) => {
        const base = guardPorts(broken, dialed);
        const ports: EntraStartPorts = {
          ...base,
          supabaseBaseUrl: () => {
            base.dial("supabaseBaseUrl");
            return BASE;
          },
          allowedEntraIssuers: async () => {
            base.dial("allowedEntraIssuers");
            return ["6f1e0000-0000-4000-8000-0000000000aa"];
          },
        };
        return handleEntraSignInRequest({ request, ports });
      },
    },
  ];

  const cases = endpoints.flatMap((endpoint) =>
    (["findHost", "rateLimitKey", "allowRequest"] as const).map((broken) => ({ endpoint, broken })),
  );

  it.each(cases)("$endpoint.name: a throwing $broken answers unavailable, not a 500", async ({ endpoint, broken }) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const dialed: string[] = [];
    const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    const request = new Request(`https://${HOST}${endpoint.path}`, {
      method: "POST",
      headers: {
        origin: `https://${HOST}`,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": CLIENT_IP,
      },
      body: new URLSearchParams({ csrf_token: csrf, ...endpoint.fields }).toString(),
    });

    const response = await endpoint.run(request, broken, dialed);

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") as string);
    expect(location.host).toBe(HOST);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("outcome")).toBe("unavailable");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(dialed).toEqual([]);

    // One fixed line naming the step and the host; the adapter's error text names a binding and
    // stays out of the log as well as the response.
    expect(errors).toHaveBeenCalledTimes(1);
    const [message, fields] = errors.mock.calls[0] as [string, Record<string, unknown>];
    expect(typeof message).toBe("string");
    expect(fields).toEqual({ host: HOST, step: broken });
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain(BINDING_ERROR);
    expect(logged).not.toContain(LIMITER_ERROR);
  });
});

/**
 * T-102 review gap: `resolveActiveTenantHost` gives a registered host whose organisation is not
 * active the same bare 404 as an unknown host. A redirect to "unavailable" there would tell anyone
 * probing that the host exists, so every endpoint on the shared helper pins the 404 for a host the
 * registry *does* know, with a "suspended" and a "provisioning" organisation. Every port past the
 * host lookup records its call: none may run, and nothing is logged.
 */
describe("a registered host whose organisation is not active gets a bare 404 (T-102)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type NotActive = "suspended" | "provisioning";

  interface Calls {
    dialed: string[];
    limiter: string[];
  }

  /** The registry knows HOST, but its organisation is not live; every later port records itself. */
  function notActivePorts(status: NotActive, calls: Calls) {
    const record: HostRecord = { organisationId: C1, organisationStatus: status };
    return {
      now: () => NOW,
      signingSecret: () => SECRET,
      findHost: async (host: string): Promise<HostRecord | null> => (host === HOST ? record : null),
      rateLimitKey: async (input: { host: string; material: string }) => {
        calls.limiter.push("rateLimitKey");
        return `${input.host}|${input.material}`;
      },
      allowIpRequest: async () => {
        calls.limiter.push("allowIpRequest");
        return true;
      },
      allowEmailRequest: async () => {
        calls.limiter.push("allowEmailRequest");
        return true;
      },
      allowRequest: async () => {
        calls.limiter.push("allowRequest");
        return true;
      },
      sessionStore: () => {
        calls.dialed.push("sessionStore");
        return null;
      },
      tokenCipher: () => {
        calls.dialed.push("tokenCipher");
        return null;
      },
      tokenRefresher: () => {
        calls.dialed.push("tokenRefresher");
        return { refresh: async () => null };
      },
      findMembership: async () => {
        calls.dialed.push("findMembership");
        return null;
      },
      redeemInvitation: async () => {
        calls.dialed.push("redeemInvitation");
        return "not_found" as const;
      },
    };
  }

  async function formPost(path: string, fields: Record<string, string>): Promise<Request> {
    const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    return new Request(`https://${HOST}${path}`, {
      method: "POST",
      headers: {
        origin: `https://${HOST}`,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": CLIENT_IP,
      },
      body: new URLSearchParams({ csrf_token: csrf, ...fields }).toString(),
    });
  }

  const handlers: Array<{ name: string; run: (status: NotActive, calls: Calls) => Promise<Response> }> = [
    {
      name: "magic-link request",
      run: async (status, calls) => {
        const ports: MagicLinkRequestPorts = {
          ...notActivePorts(status, calls),
          sendMagicLink: async () => {
            calls.dialed.push("sendMagicLink");
            return "accepted";
          },
        };
        return handleMagicLinkRequest({ request: await formPost("/auth/magic-link", { email: "owner1@company1.test" }), ports });
      },
    },
    {
      name: "password sign-in",
      run: async (status, calls) => {
        const ports: PasswordSignInPorts = {
          ...notActivePorts(status, calls),
          exchangePasswordCredentials: async () => {
            calls.dialed.push("exchangePasswordCredentials");
            return { ok: false, reason: "invalid_or_expired" };
          },
        };
        const request = await formPost("/auth/password", { email: "owner1@company1.test", password: "synthetic-password-0000" });
        return handlePasswordSignIn({ request, ports });
      },
    },
    {
      name: "password reset",
      run: async (status, calls) => {
        const ports: PasswordResetPorts = {
          ...notActivePorts(status, calls),
          revokeUserSessions: async () => {
            calls.dialed.push("revokeUserSessions");
            return true;
          },
          sendPasswordRecovery: async () => {
            calls.dialed.push("sendPasswordRecovery");
            return "accepted";
          },
        };
        return handlePasswordResetRequest({ request: await formPost("/auth/password-reset", { email: "owner1@company1.test" }), ports });
      },
    },
    {
      name: "Entra start",
      run: async (status, calls) => {
        const ports: EntraStartPorts = {
          ...notActivePorts(status, calls),
          supabaseBaseUrl: () => {
            calls.dialed.push("supabaseBaseUrl");
            return BASE;
          },
          allowedEntraIssuers: async () => {
            calls.dialed.push("allowedEntraIssuers");
            return ["6f1e0000-0000-4000-8000-0000000000aa"];
          },
        };
        return handleEntraSignInRequest({ request: await formPost("/auth/entra", {}), ports });
      },
    },
    {
      name: "completeMagicLink",
      run: async (status, calls) => {
        const ports: MagicLinkCallbackPorts = {
          ...notActivePorts(status, calls),
          exchangeLoginCode: async () => {
            calls.dialed.push("exchangeLoginCode");
            return { ok: false, reason: "invalid_or_expired" };
          },
        };
        // The browser holds a valid login state for this host: only the organisation's status stops it.
        const loginState = await createLoginState({ host: HOST, secret: SECRET, now: NOW, secureTransport: true });
        const params = new URLSearchParams({ code: "synthetic-auth-code", state: loginState.nonce });
        const request = new Request(`https://${HOST}/auth/callback?${params.toString()}`, {
          headers: { cookie: `${loginState.cookie.name}=${loginState.cookie.value}` },
        });
        return completeMagicLink({ request, ports });
      },
    },
    {
      name: "handleSignOut",
      run: async (status, calls) => {
        const ports: SignOutPorts = notActivePorts(status, calls);
        return handleSignOut({ request: await formPost("/auth/sign-out", {}), ports });
      },
    },
    {
      name: "handleSetPassword",
      run: async (status, calls) => {
        const ports: SetPasswordPorts = {
          ...notActivePorts(status, calls),
          updatePassword: async () => {
            calls.dialed.push("updatePassword");
            return "updated";
          },
        };
        const request = await formPost("/auth/set-password", {
          password: "correct-horse-battery-staple",
          confirm: "correct-horse-battery-staple",
        });
        return handleSetPassword({ request, ports });
      },
    },
    {
      name: "buildSetPasswordView",
      run: async (status, calls) => {
        const ports: SetPasswordPorts = {
          ...notActivePorts(status, calls),
          updatePassword: async () => {
            calls.dialed.push("updatePassword");
            return "updated";
          },
        };
        const view = await buildSetPasswordView({ request: new Request(`https://${HOST}${SET_PASSWORD_PATH}`), ports });
        // A form would mean the host was treated as a live tenant; the refusal is the response it hands back.
        if (view.kind !== "redirect") throw new Error("expected the view to refuse a non-active organisation");
        return view.response;
      },
    },
  ];

  const cases = handlers.flatMap((handler) =>
    (["suspended", "provisioning"] as const).map((status) => ({ handler, status })),
  );

  it.each(cases)("$handler.name: a $status organisation's host gets a bare 404", async ({ handler, status }) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: Calls = { dialed: [], limiter: [] };

    const response = await handler.run(status, calls);

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(errors).not.toHaveBeenCalled();
    expect(calls.dialed).toEqual([]);
    expect(calls.limiter).toEqual([]);
  });
});

/**
 * #627 (owner decision, 2026-12-23): anyone can fetch a sign-in page and its token, so on these forms the
 * browser's own statement of where a post came from is checked too. `Sec-Fetch-Site` refuses every value
 * but `same-origin`; a browser that does not send it is still held to the exact `Origin`.
 */
describe("sign-in posts from another site are refused on every sign-in method (#627)", () => {
  const calls: string[] = [];
  const record = async (name: string) => {
    calls.push(name);
    return true;
  };
  const ports: MagicLinkRequestPorts & PasswordSignInPorts & PasswordResetPorts & EntraStartPorts = {
    now: () => NOW,
    signingSecret: () => SECRET,
    findHost: async (host) => (host === HOST ? { organisationId: C1, organisationStatus: "active" } : null),
    rateLimitKey: async (input) => `${input.host}|${input.material}`,
    allowIpRequest: () => record("allowIpRequest"),
    allowRequest: () => record("allowRequest"),
    allowEmailRequest: () => record("allowEmailRequest"),
    sessionStore: () => ({
      insert: async () => {},
      find: async () => null,
      revoke: async () => {},
      replaceTokens: async () => false,
    }),
    tokenCipher: () => createTokenCipher({ currentVersion: "v1", keys: { v1: SECRET } }),
    findMembership: async () => null,
    redeemInvitation: async () => "not_found",
    revokeUserSessions: async () => true,
    sendMagicLink: async () => {
      await record("sendMagicLink");
      return "accepted";
    },
    sendPasswordRecovery: async () => {
      await record("sendPasswordRecovery");
      return "accepted";
    },
    exchangePasswordCredentials: async () => {
      await record("exchangePasswordCredentials");
      return { ok: false, reason: "invalid_or_expired" };
    },
    supabaseBaseUrl: () => {
      calls.push("supabaseBaseUrl");
      return BASE;
    },
    allowedEntraIssuers: async () => ["6f1e0000-0000-4000-8000-0000000000aa"],
  };

  /** `reaches` is the first step past the guards, so seeing it called means the post was let through. */
  const methods = [
    { method: "magic-link", handle: handleMagicLinkRequest, reaches: "sendMagicLink" },
    { method: "password", handle: handlePasswordSignIn, reaches: "exchangePasswordCredentials" },
    { method: "password-reset", handle: handlePasswordResetRequest, reaches: "sendPasswordRecovery" },
    { method: "entra", handle: handleEntraSignInRequest, reaches: "supabaseBaseUrl" },
  ];

  /** A genuine token for this host every time: only the two request headers under test differ. */
  async function post(method: string, headers: { origin: string; "sec-fetch-site"?: string }): Promise<Request> {
    const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    return new Request(`https://${HOST}/auth/${method}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": CLIENT_IP, ...headers },
      body: new URLSearchParams({
        csrf_token: csrf,
        email: "owner1@company1.test",
        password: "synthetic-password-0000",
      }).toString(),
    });
  }

  beforeEach(() => {
    calls.length = 0;
  });

  /** #632: the browser is on https, but a proxy handed the Worker an `http://` URL. */
  async function overHttp(method: string): Promise<Request> {
    const request = await post(method, { origin: `https://${HOST}` });
    return new Request(request.url.replace("https:", "http:"), request);
  }

  it.each(methods)("$method: an http URL outside development is unavailable, before the body is read (#632)", async ({ method, handle }) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = await overHttp(method);
    const response = await handle({ request, ports });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`https://${HOST}/login?outcome=unavailable`);
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(request.bodyUsed).toBe(false);
    // The limiters and the provider all record here.
    expect(calls).toEqual([]);
    // The whole line: no address, token or cookie value.
    expect(errors.mock.calls).toEqual([["request URL is not https", { host: HOST, step: method === "entra" ? "entra-start" : method }]]);
    errors.mockRestore();
  });

  it.each(methods)("$method: another site's post over http is still a 403 (#632)", async ({ method, handle }) => {
    const request = await overHttp(method);
    request.headers.set("origin", "https://company2.terraoi.app");
    expect((await handle({ request, ports })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it.each(methods)("$method: development over http still works (#632)", async ({ method, handle, reaches }) => {
    vi.stubEnv("NODE_ENV", "development");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handle({ request: await overHttp(method), ports });
    vi.unstubAllEnvs();
    expect(calls).toContain(reaches);
    // A refused password sets no login state; the other three set the development form of it.
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split("=")[0]);
    expect(cookies).toEqual(method === "password" ? [] : ["toi_login_state"]);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  const refused = [
    { why: "cross-site", headers: { origin: `https://${HOST}`, "sec-fetch-site": "cross-site" } },
    { why: "same-site", headers: { origin: `https://${HOST}`, "sec-fetch-site": "same-site" } },
    { why: "none", headers: { origin: `https://${HOST}`, "sec-fetch-site": "none" } },
    { why: "a wrong Origin with same-origin", headers: { origin: "https://company2.terraoi.app", "sec-fetch-site": "same-origin" } },
    { why: "a wrong Origin with no Sec-Fetch-Site", headers: { origin: "https://company2.terraoi.app" } },
  ];
  it.each(methods.flatMap((method) => refused.map((post) => ({ ...method, ...post }))))(
    "$method: refuses $why",
    async ({ method, handle, headers }) => {
      const response = await handle({ request: await post(method, headers), ports });
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toHaveLength(0);
      expect(calls).toEqual([]);
    },
  );

  const accepted = [
    { what: "same-origin", headers: { origin: `https://${HOST}`, "sec-fetch-site": "same-origin" } },
    { what: "a missing Sec-Fetch-Site", headers: { origin: `https://${HOST}` } },
  ];
  it.each(methods.flatMap((method) => accepted.map((post) => ({ ...method, ...post }))))(
    "$method: accepts $what",
    async ({ method, handle, headers, reaches }) => {
      const response = await handle({ request: await post(method, headers), ports });
      expect(response.status).not.toBe(403);
      expect(calls).toContain(reaches);
    },
  );

  // #470: `calls` holds the limiters and the provider, so an empty list means that nothing ran.
  it.each(methods)("$method: a body that breaks off is a bare 400 and nothing after it runs", async ({ method, handle }) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handle({ request: await brokenOff(await post(method, { origin: `https://${HOST}` })), ports });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
