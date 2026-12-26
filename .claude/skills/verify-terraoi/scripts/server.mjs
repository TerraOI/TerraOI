// Serves this checkout's real app on https://<host> for one browser on this machine, with loopback
// stand-ins for the outside services only. Started by `verify.mjs launch`; see ../SKILL.md.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import { serverCertificate } from "../../../../scripts/tls-fixtures.mjs";
import { ORG_ID, STATE_FILE, TENANT_HOST, TURNSTILE_HOST, appRequest, root } from "./shared.mjs";

const listen = (server) => new Promise((ok, no) => server.once("error", no).listen(0, "127.0.0.1", () => ok(server.address().port)));
const readBody = async (req) => { let text = ""; for await (const part of req) text += part; return text; };

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="32" viewBox="0 0 128 32"><rect width="32" height="32" rx="6" fill="#183B66"/><text x="40" y="22" font-family="Arial,sans-serif" font-size="16" fill="#17252B">Company1</text></svg>`;

/** The row `load_public_brand` returns, for a synthetic Company1. */
const brandRow = (mode) => ({
  mode, display_name: "Company1", descriptor: "Operational Intelligence", tagline: "Your operational workspace.",
  primary_color: "#183B66", on_primary_color: "#FFFFFF", accent_color: "#637D99",
  logo_path: "1/company1-logo.svg", logo_bytes: Buffer.byteLength(LOGO), favicon_path: null, favicon_bytes: null,
  support_label: "Contact your workspace administrator", support_url: null, report_owner: "Company1",
  email_sender_name: "Company1 Workspace", document_prefix: "C1OPS", show_powered_by: mode === "powered",
});

/** Turnstile's browser API, always passing: a token on render and a new one on reset. The server-side check has no stand-in. */
const TURNSTILE_JS = `(()=>{let pass;window.turnstile={render(el,o){pass=()=>setTimeout(()=>{o.callback("synthetic-token");el.textContent="[verification stand-in]"},0);pass();return "w1"},reset(){pass()}}})();`;

export async function serve({ host, brand }) {
  // Set before Next is loaded: the pages read the simulated host from here, and only in development.
  process.env.NODE_ENV = "development";
  process.env.TERRAOI_DEV_HOST = host;
  process.chdir(root);

  execFileSync(process.execPath, ["scripts/copy-brand-kit.mjs"], { stdio: "ignore" }); // as `predev` does

  const calls = []; // every request the app made to the Supabase stand-in
  const token = randomBytes(16).toString("hex");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  let shutdown = () => {};

  const backend = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://loopback");
    const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (pathname.startsWith("/__verify/")) {
      if (req.headers["x-verify-token"] !== token) return reply(403, {});
      if (pathname === "/__verify/calls") return reply(200, calls);
      if (pathname === "/__verify/stop") { reply(200, {}); return shutdown(); }
      return reply(200, { pid: process.pid, host, brand, commit });
    }
    const text = await readBody(req);
    const body = text ? JSON.parse(text) : {};
    const known = body.p_host === TENANT_HOST;
    const answers = {
      "/rest/v1/rpc/resolve_tenant_host": () => [200, known ? [{ organisation_id: ORG_ID, organisation_status: "active" }] : []],
      "/rest/v1/rpc/load_public_brand": () => [200, brand === "terraoi" || !Object.values(body).includes(TENANT_HOST) ? [] : [brandRow(brand)]],
      "/rest/v1/rpc/load_public_brand_asset": () => [200, [{ content_type: "image/svg+xml", content_base64: Buffer.from(LOGO).toString("base64"), byte_size: Buffer.byteLength(LOGO) }]],
      "/rest/v1/rpc/entra_sign_in_available_v1": () => [200, false],
      "/auth/v1/otp": () => [200, {}],
      "/auth/v1/recover": () => [200, {}],
      "/auth/v1/token": () => [400, { error_code: "invalid_credentials" }],
    };
    const answer = answers[pathname]?.();
    // A password is never kept, synthetic or not.
    if ("password" in body) body.password = "[redacted]";
    calls.push({ at: new Date().toISOString(), path: pathname, query: Object.fromEntries(searchParams), body, handled: Boolean(answer) });
    reply(...(answer ?? [404, { message: "not in the verification stand-in" }]));
  });
  const backendPort = await listen(backend);

  const allow = { limit: async () => ({ success: true }) };
  // Where @opennextjs/cloudflare looks for the Worker's bindings. Keys are random per launch.
  globalThis[Symbol.for("__cloudflare-context__")] = {
    env: {
      SUPABASE_URL: `http://127.0.0.1:${backendPort}`, SUPABASE_ANON_KEY: "sb_publishable_synthetic",
      IDENTITY_SESSION_KEY: randomBytes(32).toString("base64url"), SESSION_TOKEN_KEY: randomBytes(32).toString("base64url"),
      // Present so sign-in is offered. Nothing listens there: finishing a sign-in needs a real database.
      SESSION_DB: { connectionString: "postgres://none@127.0.0.1:1/none" },
      IDENTITY_RATE_LIMITER: allow, IDENTITY_IP_RATE_LIMITER: allow, IDENTITY_EMAIL_RATE_LIMITER: allow,
    },
    ctx: { waitUntil() {} }, cf: {},
  };

  // `hostname` and `port` are the public address, so `request.url` is https://<host>/… as at the edge.
  const { default: next } = await import("next");
  const app = next({ dev: true, dir: root, hostname: host, port: 443 });
  await app.prepare();
  const handle = app.getRequestHandler();
  const { key, cert } = serverCertificate(host);
  const web = https.createServer({ key, cert }, (req, res) => {
    if (req.headers.host === TURNSTILE_HOST) return res.writeHead(200, { "content-type": "text/javascript" }).end(TURNSTILE_JS);
    return handle(req, res);
  });
  // No "upgrade" listener: Next adds its own to this server. A second one makes every page reload forever.
  const port = await listen(web);

  const state = { pid: process.pid, host, brand, commit, port, backendPort, token };
  // Usable, not just listening: the first page has compiled and rendered.
  for (const page of ["/api/health", host === TENANT_HOST ? "/login" : "/"]) {
    const { status } = await appRequest(state, page);
    if (status !== 200) throw new Error(`${page} answered ${status} at launch`);
  }

  shutdown = () => { rmSync(STATE_FILE, { force: true }); process.exit(0); };
  process.on("SIGINT", shutdown).on("SIGTERM", shutdown);
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
  console.log(`READY https://${host} brand=${brand} pid=${process.pid} commit=${commit.slice(0, 8)}`);
}
