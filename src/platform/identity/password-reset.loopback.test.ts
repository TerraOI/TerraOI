import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { buildIdentityPorts } from "./adapters";
import { issueCsrfToken } from "./csrf";
import { handlePasswordResetRequest } from "./password-reset";
import { SIGNIN_EMAIL_LIMIT, SIGNIN_EMAIL_TOTAL_LIMIT, SIGNIN_IP_LIMIT } from "./signin-request";

/**
 * #764: asking for a reset never shows whether an address has an account.
 *
 * A loopback server stands in for Supabase and behaves as its `/recover` does: an address with an
 * account is mailed once and then refused with a 429 for a minute, and an address without one gets a
 * 200 every time. The handler, the adapter and `fetch` are the real ones.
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
const providerAnswers: number[] = [];
/** Answers every recover call with this status instead of behaving like Supabase. */
let forcedStatus: number | null = null;

function recoverStatus(email: string): number {
  if (forcedStatus !== null) return forcedStatus;
  if (email !== KNOWN) return 200;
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
      if (!path.startsWith("/auth/v1/recover")) {
        res.writeHead(404).end();
        return;
      }
      const { email } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { email: string };
      const status = recoverStatus(email);
      providerAnswers.push(status);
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

/** A fixed-window counter with the same shape as the Workers rate-limiting binding. */
function counter(limit: number) {
  const counts = new Map<string, number>();
  return {
    async limit({ key }: { key: string }) {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= limit };
    },
  };
}

/** One visitor's requests, with limiters of their own at the ruled limits. */
function visitor() {
  const ports = {
    ...buildIdentityPorts({
      SUPABASE_URL: origin,
      SUPABASE_ANON_KEY: "synthetic-anon-key-not-a-real-key",
      IDENTITY_SESSION_KEY: SECRET,
      IDENTITY_RATE_LIMITER: counter(SIGNIN_EMAIL_LIMIT.limit),
      IDENTITY_IP_RATE_LIMITER: counter(SIGNIN_IP_LIMIT.limit),
      IDENTITY_EMAIL_RATE_LIMITER: counter(SIGNIN_EMAIL_TOTAL_LIMIT.limit),
    }),
    now: () => NOW,
    revokeUserSessions: async () => true,
  };
  return async (email: string) => {
    const csrf = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    const response = await handlePasswordResetRequest({
      request: new Request(`https://${HOST}/auth/password-reset`, {
        method: "POST",
        headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7" },
        body: new URLSearchParams({ csrf_token: csrf, email }).toString(),
      }),
      ports,
    });
    return wholeAnswer(response);
  };
}

/** Everything the browser can see. */
async function wholeAnswer(response: Response) {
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

describe("a reset request never shows whether the address has an account (#764)", () => {
  it("a 429 from Supabase gives the same whole answer as a 200", async () => {
    captureLogs();
    const ask = visitor();
    const first = await ask(KNOWN);
    const repeat = await ask(KNOWN);
    expect(providerAnswers).toEqual([200, 429]);
    expect(repeat).toEqual(first);
    expect(first.status).toBe(303);
    expect(first.location).toBe(page("link_sent"));
    expect(first.cookies).toHaveLength(1);
    expect(first.cookies[0]).toMatch(/^__Host-toi_login_state=[^;]+;/);
  });

  it("known and unknown addresses reach our limit after the same number of requests, with the same answers", async () => {
    captureLogs();
    const requests = SIGNIN_EMAIL_LIMIT.limit + 2;
    const askRepeatedly = async (email: string) => {
      const ask = visitor();
      const answers = [];
      for (let n = 0; n < requests; n += 1) answers.push(await ask(email));
      return { answers, provider: providerAnswers.splice(0) };
    };
    const known = await askRepeatedly(KNOWN);
    const unknown = await askRepeatedly(UNKNOWN);

    expect(known.answers).toEqual(unknown.answers);
    expect(known.answers.map((answer) => answer.location)).toEqual([
      ...Array<string>(SIGNIN_EMAIL_LIMIT.limit).fill(page("link_sent")),
      page("rate_limited"),
      page("rate_limited"),
    ]);
    // The provider did tell the two apart, and it was never asked about a request our limit refused.
    expect(known.provider).toEqual([200, 429, 429, 429, 429]);
    expect(unknown.provider).toEqual([200, 200, 200, 200, 200]);
  });

  it.each([400, 401, 403, 422, 500, 503])("a %i from Supabase still answers unavailable", async (status) => {
    const logs = captureLogs();
    forcedStatus = status;
    const answer = await visitor()(KNOWN);
    expect(providerAnswers).toEqual([status]);
    expect(answer.location).toBe(page("unavailable"));
    expect(logs()).toEqual([["password reset request failed", { host: HOST, step: "sendPasswordRecovery" }]]);
  });

  it("a 429 is logged once, with no address, token or provider text", async () => {
    const logs = captureLogs();
    forcedStatus = 429;
    const answer = await visitor()(KNOWN);
    expect(logs()).toEqual([
      ["password reset request refused", { host: HOST, step: "sendPasswordRecovery", reason: "provider_rate_limited" }],
    ]);
    const written = JSON.stringify(logs());
    expect(written).not.toContain(KNOWN);
    expect(written).not.toContain(PROVIDER_TEXT);
    expect(written).not.toContain(answer.cookies[0]?.split(/[=;]/)[1]);
  });
});
