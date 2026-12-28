import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import path from "node:path";

import "next/dist/server/node-environment-baseline";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { NodeNextRequest, NodeNextResponse } from "next/dist/server/base-http/node";
import { sendResponse } from "next/dist/server/send-response";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GET as authCallback } from "@/app/auth/callback/route";
import { GET as health } from "@/app/api/health/route";
import { POST as createUpload } from "@/app/api/knowledge/uploads/route";
import { BRAND_ASSET_SVG_CSP, serveBrandAsset } from "@/platform/branding/serve-brand-asset";
import { storedFileHeaders } from "@/platform/knowledge/stored-file";
import proxy from "@/proxy";

import nextConfig from "../next.config";

// The headers of #539 and #900 over a real socket. Each request does what a server does with it: the
// matching `headers()` rules (Next's own matcher) and the real proxy's headers are set on the response
// first, then the real route handler answers through Next's own `sendResponse`. That function drops a handler's header when the
// config already set one of the same name, so this shows which of two policies a browser receives.
//
// When the config and the proxy set the same header, Next sends the proxy's and OpenNext the config's
// (its `routingHandler.js`). So `wire` asks once in each order, and both must give the same headers.
//
// Not shown here: Next's page renderer (the page is a stand-in behind the real proxy), and what
// OpenNext and Cloudflare do on staging. No build, no fixed port, no external network.

const HEADERS = {
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; script-src 'nonce-*' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; connect-src 'self'; " +
    "frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "strict-transport-security": "max-age=31536000",
};

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

async function handle(request) {
  const { pathname } = new URL(request.url);
  if (pathname === "/login") {
    return new Response("<!doctype html><title>page</title>", { headers: { "content-type": "text/html" } });
  }
  if (pathname === "/api/health") return health();
  if (pathname === "/api/knowledge/uploads") return createUpload(request);
  if (pathname === "/auth/callback") return authCallback(request);
  if (pathname.startsWith("/brand-assets/")) {
    const [, , configVersion, name] = pathname.split("/").map(decodeURIComponent); // as Next does for params
    const readAsset = async () => (name === "logo.svg" ? { contentType: "image/svg+xml", bytes: SVG } : undefined);
    return serveBrandAsset(request, { configVersion, name }, { readAsset });
  }
  // The two routes that send a stored file.
  if (pathname === "/api/evidence/pdf") return new Response("%PDF-", { headers: storedFileHeaders("application/pdf") });
  if (pathname === "/api/evidence/docx") return new Response("PK", { headers: storedFileHeaders("application/x-unknown") });
  if (pathname === "/api/knowledge/review/file/pdf") return new Response("%PDF-", { headers: storedFileHeaders("application/pdf") });
  return new Response(null, { status: 404 });
}

let server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const url = `https://company1.terraoi.app${req.url}`;
      const configured = await unstable_getResponseFromNextConfig({ url, nextConfig });
      const proxied = proxy(new NextRequest(url, { method: req.method }));
      const layers = [configured.headers, proxied.headers];
      if (req.headers["x-test-server"] === "opennext") layers.reverse();
      for (const [name, value] of layers.flatMap((headers) => [...headers])) {
        if (!name.startsWith("x-middleware-")) res.setHeader(name, value);
      }
      const response = await handle(new Request(url, { method: req.method }));
      await sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), response);
    })().catch((error) => res.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = server.address().port;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

async function wire(url, method = "GET") {
  const [next, openNext] = [await ask(url, method, "next"), await ask(url, method, "opennext")];
  expect(openNext, "OpenNext's order gives the same answer").toEqual(next);
  return next;
}

/** `headersDistinct` keeps every value that was sent, so a second, different one cannot hide. */
async function ask(url, method, server) {
  const client = httpRequest({ host: "127.0.0.1", port, path: url, method, agent: false, headers: { "x-test-server": server } });
  client.end();
  const [response] = await once(client, "response");
  response.resume();
  await once(response, "end");
  const headers = Object.fromEntries(Object.keys(HEADERS).map((name) => [name,
    response.headersDistinct[name]?.map((value) => value.replace(/'nonce-[A-Za-z0-9+/]{22}=='/, "'nonce-*'"))]));
  return { status: response.statusCode, location: response.headers.location, headers };
}

function single(overrides = {}) {
  return Object.fromEntries(Object.entries({ ...HEADERS, ...overrides }).map(([name, value]) => [name, [value]]));
}

describe("security headers on every app response (#539)", () => {
  it("a page", async () => {
    expect(await wire("/login")).toMatchObject({ status: 200, headers: single() });
  });

  it("the root path", async () => {
    expect((await wire("/")).headers).toEqual(single());
  });

  it("an API response", async () => {
    expect(await wire("/api/health")).toMatchObject({ status: 200, headers: single() });
  });

  it("an API error", async () => {
    expect(await wire("/api/knowledge/uploads", "POST")).toMatchObject({ status: 503, headers: single() });
  });

  it("a redirect", async () => {
    const response = await wire("/auth/callback");
    expect(response).toMatchObject({ status: 303, headers: single() });
    expect(response.location).toContain("/login");
  });
});

describe("a route's own stricter policy survives, and also refuses framing (#539)", () => {
  it.each(["/api/evidence/pdf", "/api/evidence/docx", "/api/knowledge/review/file/pdf"])("stored file %s is sandboxed", async (url) => {
    const own = storedFileHeaders("application/pdf")["content-security-policy"];
    expect(own).toBe("sandbox");
    const csp = `${own}; frame-ancestors 'none'`;
    expect(await wire(url)).toMatchObject({ status: 200, headers: single({ "content-security-policy": csp }) });
  });

  it.each([
    ["/brand-assets/1/logo.svg", 200],
    ["/brand-assets/1/logo%2Esvg", 200],
    ["/brand-assets/1/other.png", 404],
  ])("brand asset %s keeps the SVG policy", async (url, status) => {
    const csp = `${BRAND_ASSET_SVG_CSP}; frame-ancestors 'none'`;
    expect(await wire(url)).toMatchObject({ status, headers: single({ "content-security-policy": csp }) });
  });
});

describe("public/_headers: static files that skip the app (#539)", () => {
  const repo = path.resolve(import.meta.dirname, "..");
  const rules = new Map();
  let current;
  for (const line of readFileSync(path.join(repo, "public", "_headers"), "utf8").split(/\r?\n/)) {
    if (line.startsWith("/")) rules.set(line, (current = []));
    else if (line.trim() !== "") current.push(line.trim());
  }

  // Cloudflare joins the values when two rules set the same header, so each file must match one rule.
  const matching = (url) =>
    [...rules].filter(([rule]) => (rule.endsWith("*") ? url.startsWith(rule.slice(0, -1)) : url === rule));

  it("every static file gets nosniff from exactly one rule", () => {
    const own = readdirSync(path.join(repo, "public"), { withFileTypes: true })
      .filter((entry) => entry.name !== "_headers")
      .map((entry) => (entry.isDirectory() ? `/${entry.name}/x` : `/${entry.name}`));
    // OpenNext adds the last two to the uploaded folder: Next's build output and its build id.
    for (const url of [...own, "/brand/v1/svg/logo.svg", "/_next/static/chunks/a.js", "/BUILD_ID"]) {
      const found = matching(url);
      expect(found, url).toHaveLength(1);
      expect(found[0][1], url).toContain("X-Content-Type-Options: nosniff");
    }
    expect(existsSync(path.join(repo, "src", "app", "favicon.ico"))).toBe(false); // it would be copied too
  });
});
