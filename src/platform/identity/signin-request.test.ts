import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "@/platform/tenancy/resolve-tenant-context";

import { issueCsrfToken } from "./csrf";
import { handleEntraSignInRequest, type EntraStartPorts } from "./entra-linking";
import { handlePasswordResetRequest, type PasswordResetPorts } from "./password-reset";
import { handlePasswordSignIn, type PasswordSignInPorts } from "./password-signin";
import { handleMagicLinkRequest, type MagicLinkRequestPorts } from "./request-magic-link";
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
  it("scopes address-bearing methods by method|email and Entra by entra-start|ip", () => {
    const req = new Request(`https://${HOST}/auth/entra`, {
      headers: { "cf-connecting-ip": CLIENT_IP },
    });
    expect(limitMaterial("magic-link", "owner1@company1.test", req)).toBe("magic-link|owner1@company1.test");
    expect(limitMaterial("magic-link", null, req)).toBe("magic-link|invalid-address");
    expect(limitMaterial("password", null, req)).toBe("password|invalid-address");
    expect(limitMaterial("password-reset", null, req)).toBe("password-reset|invalid-address");
    expect(limitMaterial("entra-start", null, req)).toBe(`entra-start|${CLIENT_IP}`);
    expect(limitMaterial("entra-start", "ignored@example.test", req)).toBe(`entra-start|${CLIENT_IP}`);
  });

  it("uses a missing-ip sentinel when CF-Connecting-IP is absent, not invalid-address", () => {
    const req = new Request(`https://${HOST}/auth/entra`);
    expect(limitMaterial("entra-start", null, req)).toBe("entra-start|missing-ip");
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
      // First malformed post spends magic-link|invalid-address; later ones are rate-limited on that
      // bucket alone — Entra's key is still free.
      if (i === 0) {
        expect(response.status).toBe(303);
        expect(new URL(response.headers.get("location") as string).searchParams.get("outcome")).toBe("link_sent");
      } else {
        expect(new URL(response.headers.get("location") as string).searchParams.get("outcome")).toBe("rate_limited");
      }
    }

    expect(limiterKeys.every((entry) => entry.material === "magic-link|invalid-address")).toBe(true);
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
          sendMagicLink: async () => base.dial("sendMagicLink"),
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
          sendPasswordRecovery: async () => base.dial("sendPasswordRecovery"),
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
