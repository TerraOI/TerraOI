import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildIdentityPorts } from "./adapters";
import { issueCsrfToken } from "./csrf";
import { handlePasswordResetRequest } from "./password-reset";
import { handleMagicLinkRequest } from "./request-magic-link";

/**
 * #991: a magic link request after a password reset request never shows whether an address has an
 * account.
 *
 * A loopback server stands in for Supabase. For an address with an account, `/recover` and `/otp`
 * share one timer, so either one refuses with a 429 for a minute after the other. An address without
 * an account has no such timer, and its first `/otp` is a sign-up. The handlers, the adapter and
 * `fetch` are the real ones.
 */

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const NOW = 1_800_000_000;
const HOST = "company1.terraoi.app";
const ORG = "11111111-1111-4111-8111-111111111111";
const KNOWN = "owner1@company1.test";
const UNKNOWN = "no-such-person@example.test";
const PROVIDER_TEXT = "For security purposes, you can only request this after 42 seconds.";

let server: Server;
let origin = "";
const mailed = new Set<string>();
/** What the provider answered, in order. */
const providerAnswers: string[] = [];
/** Answers every magic link call with this status instead of behaving like Supabase. */
let forcedStatus: number | null = null;

function providerStatus(call: "recover" | "otp", email: string): number {
  if (call === "otp" && forcedStatus !== null) return forcedStatus;
  if (call === "recover" && email !== KNOWN) return 200;
  if (mailed.has(email)) return 429;
  mailed.add(email);
  return 200;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      if (path.startsWith("/rest/v1/rpc/resolve_tenant_host")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ organisation_id: ORG, organisation_status: "active" }]));
        return;
      }
      const call = path.startsWith("/auth/v1/recover") ? "recover" : path.startsWith("/auth/v1/otp") ? "otp" : null;
      if (call === null) {
        res.writeHead(404).end();
        return;
      }
      const { email } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { email: string };
      const status = providerStatus(call, email);
      providerAnswers.push(`${call} ${status}`);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 200 ? "{}" : JSON.stringify({ code: status, msg: `${PROVIDER_TEXT} ${email}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  mailed.clear();
  providerAnswers.length = 0;
  forcedStatus = null;
  // The nonce is the only random part of an answer. Fixing it lets two whole answers be compared,
  // cookie value included.
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    if (array instanceof Uint8Array) array.fill(7);
    return array;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const HANDLERS = {
  "/auth/password-reset": handlePasswordResetRequest,
  "/auth/magic-link": handleMagicLinkRequest,
};

/** Posts one form and returns everything the browser can see. Our own limits never refuse here. */
async function ask(path: keyof typeof HANDLERS, email: string) {
  const unlimited = { limit: async () => ({ success: true }) };
  const ports = {
    ...buildIdentityPorts({
      SUPABASE_URL: origin,
      SUPABASE_ANON_KEY: "synthetic-anon-key-not-a-real-key",
      IDENTITY_SESSION_KEY: SECRET,
      IDENTITY_RATE_LIMITER: unlimited,
      IDENTITY_IP_RATE_LIMITER: unlimited,
      IDENTITY_EMAIL_RATE_LIMITER: unlimited,
    }),
    now: () => NOW,
    revokeUserSessions: async () => true,
  };
  const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
  const response = await HANDLERS[path]({
    request: new Request(`https://${HOST}${path}`, {
      method: "POST",
      headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7" },
      body: new URLSearchParams({ csrf_token: csrf, email }).toString(),
    }),
    ports,
  });
  return {
    status: response.status,
    statusText: response.statusText,
    location: response.headers.get("location"),
    cookies: response.headers.getSetCookie(),
    headers: [...response.headers],
    body: await response.text(),
  };
}

const page = (outcome: string) => `https://${HOST}/login?outcome=${outcome}`;

function captureLogs(): () => unknown[][] {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  return () => spies.flatMap((spy) => spy.mock.calls as unknown[][]);
}

describe("a magic link request never shows whether the address has an account (#991)", () => {
  it("a reset request and then a magic link request answer the same with and without an account", async () => {
    captureLogs();
    const askBoth = async (email: string) => {
      const answers = [await ask("/auth/password-reset", email), await ask("/auth/magic-link", email)];
      return { answers, provider: providerAnswers.splice(0) };
    };
    const known = await askBoth(KNOWN);
    const unknown = await askBoth(UNKNOWN);

    // The provider did tell the two apart.
    expect(known.provider).toEqual(["recover 200", "otp 429"]);
    expect(unknown.provider).toEqual(["recover 200", "otp 200"]);
    expect(known.answers).toEqual(unknown.answers);
  });

  it("a 429 from Supabase gives the same whole answer as a 200", async () => {
    captureLogs();
    const first = await ask("/auth/magic-link", KNOWN);
    const repeat = await ask("/auth/magic-link", KNOWN);
    expect(providerAnswers).toEqual(["otp 200", "otp 429"]);
    expect(repeat).toEqual(first);
    expect(first.status).toBe(303);
    expect(first.location).toBe(page("link_sent"));
    expect(first.cookies).toHaveLength(1);
    expect(first.cookies[0]).toMatch(/^__Host-toi_login_state=[^;]+;/);
  });

  it.each([400, 401, 403, 422, 500, 503])("a %i from Supabase still answers unavailable", async (status) => {
    const logs = captureLogs();
    forcedStatus = status;
    const answer = await ask("/auth/magic-link", KNOWN);
    expect(providerAnswers).toEqual([`otp ${status}`]);
    expect(answer.location).toBe(page("unavailable"));
    expect(logs()).toEqual([["magic-link send failed", { host: HOST, step: "sendMagicLink" }]]);
  });

  it("a 429 is logged once, with no address, token or provider text", async () => {
    const logs = captureLogs();
    forcedStatus = 429;
    const answer = await ask("/auth/magic-link", KNOWN);
    expect(logs()).toEqual([
      ["magic-link request refused", { host: HOST, step: "sendMagicLink", reason: "provider_rate_limited" }],
    ]);
    const written = JSON.stringify(logs());
    expect(written).not.toContain(KNOWN);
    expect(written).not.toContain(PROVIDER_TEXT);
    expect(written).not.toContain(answer.cookies[0]?.split(/[=;]/)[1]);
  });
});
