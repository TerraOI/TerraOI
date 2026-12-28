import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

import proxy, { contentSecurityPolicy, routedHostHeaders } from "./proxy";

// ADR-0006, rule 1: `src/proxy.ts` reads the host off `new URL(request.url).host`, **deletes any
// inbound `x-toi-routed-host`**, and sets it fresh. A client can never supply the value, because
// the proxy overwrites it on every request. These are the packet's three named negatives, at the
// proxy layer: the forged inbound header is replaced (also as a duplicate header line), the value
// comes from the URL and never from `Host`, and the proxy always passes the request through.

function inbound(headers: Record<string, string | string[]>): Headers {
  const h = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) for (const v of value) h.append(name, v);
    else h.set(name, value);
  }
  return h;
}

describe("routedHostHeaders (ADR-0006 rule 1, pure half)", () => {
  it("replaces a forged inbound x-toi-routed-host with the routed URL's host", () => {
    const h = inbound({
      host: "company1.terraoi.app",
      [ROUTED_HOST_HEADER]: "company2.terraoi.app",
    });
    const out = routedHostHeaders(h, "https://company1.terraoi.app/login");
    expect(out.get(ROUTED_HOST_HEADER)).toBe("company1.terraoi.app");
  });

  it("collapses duplicate forged lines to exactly one authoritative value", () => {
    const h = inbound({
      host: "company1.terraoi.app",
      [ROUTED_HOST_HEADER]: ["company2.terraoi.app", "evil.example"],
    });
    // Before the rewrite the two forged values are both present; after it, neither survives.
    expect(h.get(ROUTED_HOST_HEADER)).toBe("company2.terraoi.app, evil.example");
    const out = routedHostHeaders(h, "https://company1.terraoi.app/login");
    expect(out.get(ROUTED_HOST_HEADER)).toBe("company1.terraoi.app");
  });

  it("takes the host from the URL, never from Host or X-Forwarded-Host", () => {
    const h = inbound({
      host: "company2.terraoi.app",
      "x-forwarded-host": "company2.terraoi.app",
    });
    const out = routedHostHeaders(h, "https://company1.terraoi.app/chat");
    expect(out.get(ROUTED_HOST_HEADER)).toBe("company1.terraoi.app");
    // The headers a page must never read are passed through untouched: the proxy does not
    // sanitize them, it only makes the authoritative one available (ADR-0006 rule 2).
    expect(out.get("host")).toBe("company2.terraoi.app");
    expect(out.get("x-forwarded-host")).toBe("company2.terraoi.app");
  });

  it("does not mutate the caller's headers object", () => {
    const h = inbound({ [ROUTED_HOST_HEADER]: "forged.example" });
    routedHostHeaders(h, "https://company1.terraoi.app/");
    expect(h.get(ROUTED_HOST_HEADER)).toBe("forged.example");
  });

  it("sets nothing when the URL cannot be parsed, so the page fails closed instead of guessing", () => {
    const h = inbound({ [ROUTED_HOST_HEADER]: "forged.example" });
    const out = routedHostHeaders(h, "not a url");
    expect(out.get(ROUTED_HOST_HEADER)).toBeNull();
  });

  it("keeps the inbound cookie and other headers intact", () => {
    const h = inbound({ cookie: "toi_session=opaque", "user-agent": "ua" });
    const out = routedHostHeaders(h, "https://company1.terraoi.app/login");
    expect(out.get("cookie")).toBe("toi_session=opaque");
    expect(out.get("user-agent")).toBe("ua");
    expect(out.get(ROUTED_HOST_HEADER)).toBe("company1.terraoi.app");
  });
});

describe("proxy(request) (ADR-0006 rule 1, Next half)", () => {
  it("sends the routed host as a request-header override and drops the forged value", () => {
    // Next applies a proxy's request-header rewrite through `x-middleware-override-headers` plus
    // one `x-middleware-request-<name>` entry per overridden header — the shape the edge forwards
    // to the page. Observed against Next 16.4.5 before this test was written, not assumed.
    const request = new NextRequest("https://company1.terraoi.app/login", {
      headers: inbound({
        host: "company1.terraoi.app",
        [ROUTED_HOST_HEADER]: "company2.terraoi.app",
        cookie: "toi_session=opaque",
      }),
    });
    const res = proxy(request);
    expect(res.headers.get("x-middleware-override-headers")).toContain(ROUTED_HOST_HEADER);
    expect(res.headers.get(`x-middleware-request-${ROUTED_HOST_HEADER}`)).toBe("company1.terraoi.app");
    expect([...res.headers.values()].join("\n")).not.toContain("company2.terraoi.app");
  });

  it("always passes the request through: never a redirect, never a block", () => {
    const request = new NextRequest("https://company1.terraoi.app/anything/at/all");
    const res = proxy(request);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.status).toBe(200);
  });

  it("adds the header on a request that carried none (a page with no header is the proxy's job to fix)", () => {
    const request = new NextRequest("https://company2.terraoi.app/login", {
      headers: inbound({ host: "company2.terraoi.app" }),
    });
    const res = proxy(request);
    expect(res.headers.get(`x-middleware-request-${ROUTED_HOST_HEADER}`)).toBe("company2.terraoi.app");
  });
});

describe("the script policy (#900)", () => {
  const CONTEXT = Symbol.for("__cloudflare-context__");
  const answer = (path: string, headers: Record<string, string> = {}) =>
    proxy(new NextRequest(`https://company1.terraoi.app${path}`, { headers }));
  const policyOf = (path: string, headers?: Record<string, string>) =>
    answer(path, headers).headers.get("content-security-policy") ?? "";
  const nonceOf = (policy: string) => /'nonce-([^']+)'/.exec(policy)?.[1];

  afterEach(() => {
    vi.unstubAllEnvs();
    Reflect.deleteProperty(globalThis, CONTEXT);
  });

  it("allows no inline script and no eval, and gives each response a new nonce of 16 random bytes", () => {
    const [first, second] = [policyOf("/login"), policyOf("/login")];
    const scripts = first.split("; ").find((directive) => directive.startsWith("script-src"));
    expect(scripts).toBe(`script-src 'nonce-${nonceOf(first)}' 'strict-dynamic'`);
    expect(atob(nonceOf(first) ?? "")).toHaveLength(16);
    expect(nonceOf(second)).not.toBe(nonceOf(first));
  });

  it("gives the page the same policy as the browser, and drops one that the client sent", () => {
    const response = answer("/login", { "content-security-policy": "script-src 'nonce-forged'" });
    const sent = response.headers.get("content-security-policy");
    expect(response.headers.get("x-middleware-request-content-security-policy")).toBe(sent);
    expect(sent).not.toContain("forged");
  });

  it("lets a page connect to the configured Storage origin and no other", () => {
    const connect = () => policyOf("/knowledge/upload").split("; ").find((directive) => directive.startsWith("connect-src"));
    expect(connect()).toBe("connect-src 'self'");
    Reflect.set(globalThis, CONTEXT, { env: { SUPABASE_URL: "https://synthetic.supabase.co/" }, ctx: {}, cf: {} });
    expect(connect()).toBe("connect-src 'self' https://synthetic.supabase.co");
    Reflect.set(globalThis, CONTEXT, { env: { SUPABASE_URL: "not a url; script-src *" }, ctx: {}, cf: {} });
    expect(connect()).toBe("connect-src 'self'");
  });

  it("allows eval in development only", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(contentSecurityPolicy({ nonce: "n", storage: null })).toContain("'unsafe-eval'");
    vi.stubEnv("NODE_ENV", "production");
    expect(contentSecurityPolicy({ nonce: "n", storage: null })).not.toContain("'unsafe-eval'");
  });

  it.each(["/brand-assets/1/logo.svg", "/api/evidence/x", "/api/knowledge/review/file/x"])(
    "sets none on %s, which has its own in next.config.ts", (path) => {
      expect(policyOf(path)).toBe("");
      expect(answer(path).headers.get(`x-middleware-request-${ROUTED_HOST_HEADER}`)).toBe("company1.terraoi.app");
    });

  it.each(["/", "/brand-assets", "/api/evidence", "/api/knowledge/review/text"])("sets one on %s", (path) => {
    expect(nonceOf(policyOf(path))).toBeDefined();
  });
});
