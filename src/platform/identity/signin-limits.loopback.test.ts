import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { buildIdentityPorts, type IdentityEnv } from "./adapters";
import { issueCsrfToken } from "./csrf";
import { handleMagicLinkRequest } from "./request-magic-link";
import { handlePasswordSignIn } from "./password-signin";
import { SIGNIN_EMAIL_LIMIT, SIGNIN_EMAIL_TOTAL_LIMIT, SIGNIN_IP_LIMIT } from "./signin-request";

/**
 * #547 acceptance: three sign-in limits, checked in order: per IP, per email from one IP, and per
 * email across all IPs. All refuse with the same answer, IPv6 clients are grouped by their /64, and a
 * missing limiter binding still refuses sign-in. The handlers are the real ones
 * over `buildIdentityPorts`; the provider is a loopback listener (COORDINATION.md §6a).
 */

const HOST = "company1.terraoi.app";
const ORG = "11111111-1111-4111-8111-111111111111";
const SECRET = "synthetic-signin-limits-key-not-a-real-key-0000";
const NOW = 1_800_000_000;
const COLLEAGUE = "owner1@company1.test";
const OUTSIDER_IP = "203.0.113.10";
const COLLEAGUE_IP = "198.51.100.20";

const EMAIL_LIMIT = SIGNIN_EMAIL_LIMIT.limit;
const IP_LIMIT = SIGNIN_IP_LIMIT.limit;
const TOTAL_LIMIT = SIGNIN_EMAIL_TOTAL_LIMIT.limit;

type Limiter = { limit(options: { key: string }): Promise<{ success: boolean }> };
type LimitEnv = Partial<IdentityEnv> & { IDENTITY_IP_RATE_LIMITER?: Limiter; IDENTITY_EMAIL_RATE_LIMITER?: Limiter };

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

/** `total` defaults to a fresh counter at the ruled limit; pass `null` to leave its binding out. */
function wired(limiters: { email?: Limiter; ip?: Limiter; total?: Limiter | null }) {
  const env: LimitEnv = {
    SUPABASE_URL: origin,
    SUPABASE_ANON_KEY: "synthetic-anon-key-not-a-real-key",
    IDENTITY_SESSION_KEY: SECRET,
    SESSION_TOKEN_KEY: "synthetic-loopback-token-key-not-a-real-key-0000",
  };
  if (limiters.email) env.IDENTITY_RATE_LIMITER = limiters.email;
  if (limiters.ip) env.IDENTITY_IP_RATE_LIMITER = limiters.ip;
  if (limiters.total !== null) env.IDENTITY_EMAIL_RATE_LIMITER = limiters.total ?? counter(TOTAL_LIMIT);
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
    const total: Limiter = {
      async limit() {
        order.push("total");
        return { success: true };
      },
    };
    const response = await magicLink(wired({ email, ip, total }), OUTSIDER_IP);
    expect(outcome(response)).toBe("rate_limited");
    expect(order).toEqual(["ip"]);

    order.length = 0;
    const allowed = await magicLink(wired({ email, ip: counter(IP_LIMIT), total }), OUTSIDER_IP);
    expect(outcome(allowed)).toBe("link_sent");
    expect(order).toEqual(["email", "total"]);
  });

  it("many addresses together cannot pass the limit for one email, whatever the method", async () => {
    const ports = wired({ email: counter(EMAIL_LIMIT), ip: counter(IP_LIMIT) });
    const outcomes: Array<string | null> = [];
    for (let i = 0; i < TOTAL_LIMIT + 5; i += 1) {
      const send = i % 2 === 0 ? magicLink : password;
      outcomes.push(outcome(await send(ports, `203.0.113.${i + 1}`)));
    }
    expect(outcomes.slice(0, TOTAL_LIMIT)).not.toContain("rate_limited");
    expect(outcomes.slice(TOTAL_LIMIT)).toEqual(Array(5).fill("rate_limited"));
    // Another person at the same company is not affected.
    expect(outcome(await magicLink(ports, COLLEAGUE_IP, "owner2@company1.test"))).toBe("link_sent");
  });

  it("one address cannot use up the limit an email has across all addresses", async () => {
    const total = counter(TOTAL_LIMIT);
    const ports = wired({ email: counter(EMAIL_LIMIT), ip: counter(IP_LIMIT), total });
    for (let i = 0; i < TOTAL_LIMIT + 5; i += 1) await magicLink(ports, OUTSIDER_IP);
    // Requests the per-address limit refused were never counted against the email.
    expect(total.calls).toHaveLength(EMAIL_LIMIT);
    expect(outcome(await magicLink(ports, COLLEAGUE_IP))).toBe("link_sent");
  });

  it("two IPv6 addresses in one /64 share every IP-based key; two /64 networks do not", async () => {
    const email = counter(EMAIL_LIMIT);
    const ip = counter(IP_LIMIT);
    const ports = wired({ email, ip });
    await magicLink(ports, "2001:db8:1:2::1");
    await magicLink(ports, "2001:DB8:1:2:ffff:ffff:ffff:ffff");
    await magicLink(ports, "2001:db8:1:3::1");
    for (const limiter of [email, ip]) {
      expect(limiter.calls[0]).toBe(limiter.calls[1]);
      expect(limiter.calls[2]).not.toBe(limiter.calls[0]);
    }
  });

  it("all three limits refuse with the same answer", async () => {
    const emailRefused = await answer(
      await magicLink(wired({ email: counter(0), ip: counter(IP_LIMIT) }), OUTSIDER_IP),
    );
    const ipRefused = await answer(
      await magicLink(wired({ email: counter(EMAIL_LIMIT), ip: counter(0) }), OUTSIDER_IP),
    );
    expect(emailRefused.status).toBe(303);
    expect(new URL(emailRefused.location as string).searchParams.get("outcome")).toBe("rate_limited");
    expect(ipRefused).toEqual(emailRefused);
    const totalRefused = await answer(
      await magicLink(wired({ email: counter(EMAIL_LIMIT), ip: counter(IP_LIMIT), total: counter(0) }), OUTSIDER_IP),
    );
    expect(totalRefused).toEqual(emailRefused);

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
    ["IDENTITY_EMAIL_RATE_LIMITER", { email: counter(EMAIL_LIMIT), ip: counter(IP_LIMIT), total: null }],
    ["every", { email: undefined, ip: undefined, total: null }],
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
});
