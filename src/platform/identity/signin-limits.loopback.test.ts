import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parseJsonc } from "../../../scripts/release-preflight.mjs";
import { buildIdentityPorts, type IdentityEnv } from "./adapters";
import { issueCsrfToken } from "./csrf";
import { handleMagicLinkRequest } from "./request-magic-link";
import { handlePasswordSignIn } from "./password-signin";

/**
 * #547 acceptance: a per-IP sign-in limit is checked before the per-email key, both refuse with the
 * same answer, and a missing limiter binding still refuses sign-in. The handlers are the real ones
 * over `buildIdentityPorts`; the provider is a loopback listener (COORDINATION.md §6a).
 */

const HOST = "company1.terraoi.app";
const ORG = "11111111-1111-4111-8111-111111111111";
const SECRET = "synthetic-signin-limits-key-not-a-real-key-0000";
const NOW = 1_800_000_000;
const COLLEAGUE = "owner1@company1.test";
const OUTSIDER_IP = "203.0.113.10";
const COLLEAGUE_IP = "198.51.100.20";

const EMAIL_LIMIT = 5;
const IP_LIMIT = 120;

type Limiter = { limit(options: { key: string }): Promise<{ success: boolean }> };
type LimitEnv = Partial<IdentityEnv> & { IDENTITY_IP_RATE_LIMITER?: Limiter };

let server: Server;
let origin = "";
const providerCalls: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      providerCalls.push(path);
      res.writeHead(200, { "content-type": "application/json" });
      if (path.startsWith("/rest/v1/rpc/resolve_tenant_host")) {
        const host = (JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>)["p_host"];
        res.end(JSON.stringify(host === HOST ? [{ organisation_id: ORG, organisation_status: "active" }] : []));
        return;
      }
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A fixed-window counter with the same shape as the Workers rate-limiting binding. */
function counter(limit: number): Limiter & { counts: Map<string, number>; calls: string[] } {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  return {
    counts,
    calls,
    async limit({ key }) {
      calls.push(key);
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= limit };
    },
  };
}

function wired(limiters: { email?: Limiter; ip?: Limiter }) {
  const env: LimitEnv = {
    SUPABASE_URL: origin,
    SUPABASE_ANON_KEY: "synthetic-anon-key-not-a-real-key",
    IDENTITY_SESSION_KEY: SECRET,
    SESSION_TOKEN_KEY: "synthetic-loopback-token-key-not-a-real-key-0000",
  };
  if (limiters.email) env.IDENTITY_RATE_LIMITER = limiters.email;
  if (limiters.ip) env.IDENTITY_IP_RATE_LIMITER = limiters.ip;
  const ports = buildIdentityPorts(env, {});
  return { ...ports, now: () => NOW };
}

async function magicLink(ports: ReturnType<typeof wired>, ip: string, email = COLLEAGUE) {
  const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
  return handleMagicLinkRequest({
    request: new Request(`https://${HOST}/auth/magic-link`, {
      method: "POST",
      headers: {
        origin: `https://${HOST}`,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ csrf_token: csrf, email }).toString(),
    }),
    ports,
  });
}

async function password(ports: ReturnType<typeof wired>, ip: string, email = COLLEAGUE) {
  const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
  return handlePasswordSignIn({
    request: new Request(`https://${HOST}/auth/password`, {
      method: "POST",
      headers: {
        origin: `https://${HOST}`,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ csrf_token: csrf, email, password: "synthetic-password-0000" }).toString(),
    }),
    ports,
  });
}

async function answer(response: Response) {
  return {
    status: response.status,
    location: response.headers.get("location"),
    cookies: response.headers.getSetCookie(),
    body: await response.text(),
  };
}

function outcome(response: Response): string | null {
  return new URL(response.headers.get("location") as string).searchParams.get("outcome");
}

describe("#547 sign-in limits", () => {
  it("one IP repeating a colleague's address cannot block that colleague from another IP", async () => {
    const email = counter(EMAIL_LIMIT);
    const ip = counter(IP_LIMIT);
    const ports = wired({ email, ip });

    const outsider: Array<string | null> = [];
    for (let i = 0; i < EMAIL_LIMIT + 3; i += 1) {
      outsider.push(outcome(await magicLink(ports, OUTSIDER_IP)));
    }
    expect(outsider.slice(0, EMAIL_LIMIT).every((value) => value !== "rate_limited")).toBe(true);
    expect(outsider.slice(EMAIL_LIMIT)).toEqual(["rate_limited", "rate_limited", "rate_limited"]);

    const colleague = await magicLink(ports, COLLEAGUE_IP);
    expect(outcome(colleague)).not.toBe("rate_limited");
    expect(outcome(colleague)).not.toBe("unavailable");
    expect(outcome(colleague)).toBe("link_sent");

    const colleaguePassword = await password(ports, COLLEAGUE_IP);
    expect(outcome(colleaguePassword)).not.toBe("rate_limited");
    expect(outcome(colleaguePassword)).not.toBe("unavailable");
  });

  it("checks the per-IP limit before the email key is counted", async () => {
    const order: string[] = [];
    const email: Limiter = {
      async limit() {
        order.push("email");
        return { success: true };
      },
    };
    const ip: Limiter = {
      async limit() {
        order.push("ip");
        return { success: false };
      },
    };
    const response = await magicLink(wired({ email, ip }), OUTSIDER_IP);
    expect(outcome(response)).toBe("rate_limited");
    expect(order).toEqual(["ip"]);
  });

  it("both limits refuse with the same answer", async () => {
    const emailRefused = await answer(
      await magicLink(wired({ email: counter(0), ip: counter(IP_LIMIT) }), OUTSIDER_IP),
    );
    const ipRefused = await answer(
      await magicLink(wired({ email: counter(EMAIL_LIMIT), ip: counter(0) }), OUTSIDER_IP),
    );
    expect(emailRefused.status).toBe(303);
    expect(new URL(emailRefused.location as string).searchParams.get("outcome")).toBe("rate_limited");
    expect(ipRefused).toEqual(emailRefused);

    const passwordEmail = await answer(
      await password(wired({ email: counter(0), ip: counter(IP_LIMIT) }), OUTSIDER_IP),
    );
    const passwordIp = await answer(
      await password(wired({ email: counter(EMAIL_LIMIT), ip: counter(0) }), OUTSIDER_IP),
    );
    expect(passwordIp).toEqual(passwordEmail);
    expect(passwordEmail).toEqual(emailRefused);
  });

  it.each([
    ["IDENTITY_RATE_LIMITER", { email: undefined, ip: counter(IP_LIMIT) }],
    ["IDENTITY_IP_RATE_LIMITER", { email: counter(EMAIL_LIMIT), ip: undefined }],
    ["both", { email: undefined, ip: undefined }],
  ] as const)("a missing %s binding still refuses sign-in", async (_name, limiters) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    providerCalls.length = 0;
    const response = await magicLink(wired(limiters), OUTSIDER_IP);
    expect(response.status).toBe(303);
    expect(outcome(response)).toBe("unavailable");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(providerCalls.filter((path) => path.startsWith("/auth/v1/"))).toEqual([]);
  });

  it("the per-IP limit uses CF-Connecting-IP, not X-Forwarded-For", async () => {
    const ip = counter(IP_LIMIT);
    const ports = wired({ email: counter(EMAIL_LIMIT), ip });
    const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    const post = (forwarded: string) =>
      handleMagicLinkRequest({
        request: new Request(`https://${HOST}/auth/magic-link`, {
          method: "POST",
          headers: {
            origin: `https://${HOST}`,
            "content-type": "application/x-www-form-urlencoded",
            "cf-connecting-ip": OUTSIDER_IP,
            "x-forwarded-for": forwarded,
          },
          body: new URLSearchParams({ csrf_token: csrf, email: COLLEAGUE }).toString(),
        }),
        ports,
      });
    await post("198.51.100.1");
    await post("198.51.100.2");
    expect(ip.calls).toHaveLength(2);
    expect(ip.calls[0]).toBe(ip.calls[1]);
  });

  it("wrangler.jsonc declares both sign-in limits for staging and production", () => {
    const config = parseJsonc(readFileSync(fileURLToPath(new URL("../../../wrangler.jsonc", import.meta.url)), "utf8"));
    for (const env of ["staging", "production"] as const) {
      const limits = config.env[env].ratelimits as Array<{ name: string; simple: { limit: number; period: number } }>;
      expect(limits.find((entry) => entry.name === "IDENTITY_RATE_LIMITER")?.simple).toEqual({ limit: EMAIL_LIMIT, period: 60 });
      expect(limits.find((entry) => entry.name === "IDENTITY_IP_RATE_LIMITER")?.simple).toEqual({ limit: IP_LIMIT, period: 60 });
    }
  });
});
