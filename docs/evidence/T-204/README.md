# T-204 phone-width captures (#454)

Login and chat at 375 CSS px in all three brand modes, for the plan §20.5 white-label "mobile" row
([#454](https://github.com/TerraOI/TerraOI/issues/454)). Captured on 2026-12-22 from `next dev` on the
branch that added `/dev/chat`, so they show fixture brands and fixture chat data, not a tenant's real
rows. The round "N" badge is the `next dev` indicator, not part of the app.

| File | Page | Mode |
|---|---|---|
| [sign-in-all-modes-375.png](sign-in-all-modes-375.png) | `/dev/sign-in` | terraoi, powered, customer (top to bottom) |
| [chat-terraoi-375.png](chat-terraoi-375.png) | `/dev/chat?mode=terraoi` | terraoi |
| [chat-powered-375.png](chat-powered-375.png) | `/dev/chat?mode=powered` | powered |
| [chat-customer-375.png](chat-customer-375.png) | `/dev/chat?mode=customer` | customer |

**How they were taken.** Headless Chrome driven over its DevTools protocol: one fresh tab per page,
`Emulation.setDeviceMetricsOverride` at width 375, height 812, scale 2, `mobile: true`, then a
full-height `Page.captureScreenshot`. On every page `innerWidth` and `scrollWidth` were both 375, so
nothing scrolls sideways. Chrome's own `--screenshot` flag cannot be used for this: headless Chrome
does not lay a page out narrower than about 500 px.

**Not covered here.** The staging captures of the real `/login` and `/chat` are still owed with the
rest of T-204's staging evidence (T-004 §20.8, [#396](https://github.com/TerraOI/TerraOI/issues/396)).

## Error pages and emails

The rest of the [#454](https://github.com/TerraOI/TerraOI/issues/454) row: the tenant error pages and the
outbound emails at 375 CSS px in all three brand modes. Captured on 2026-12-23 from `next dev` at commit
`80df8e3e8bcf54191169124682b3f12ea47972da` (main), with Company1, a synthetic brand. Every image was opened
and checked for the right page and brand mode.

"Width" is `document.documentElement.scrollWidth` and must not exceed 375. "Contrast" is the lowest text
contrast ratio on the page, computed from the rendered colors and opacity; WCAG AA, which
`CONTRAST_MIN_RATIO` in `brand-rules.ts` uses, needs 4.5 for text of this size.

**Passes** (width, clipping and contrast):

| File | Shows | Width | Contrast |
|---|---|---|---|
| [not-found-root-terraoi-375.png](not-found-root-terraoi-375.png) | `app/not-found.tsx`, an unmatched URL, terraoi | 375 | 4.88 |
| [not-found-root-powered-375.png](not-found-root-powered-375.png) | `app/not-found.tsx`, an unmatched URL, powered | 375 | 6.26 |
| [not-found-root-customer-375.png](not-found-root-customer-375.png) | `app/not-found.tsx`, an unmatched URL, customer | 375 | 6.26 |
| [error-tenant-powered-375.png](error-tenant-powered-375.png) | `(tenant)/error.tsx` in the shell, powered | 375 | 6.26 |
| [error-tenant-customer-375.png](error-tenant-customer-375.png) | `(tenant)/error.tsx` in the shell, customer | 375 | 6.26 |
| [not-found-tenant-powered-375.png](not-found-tenant-powered-375.png) | `(tenant)/not-found.tsx` in the shell, powered | 375 | 6.26 |
| [not-found-tenant-customer-375.png](not-found-tenant-customer-375.png) | `(tenant)/not-found.tsx` in the shell, customer | 375 | 6.26 |
| [error-global-375.png](error-global-375.png) | `app/global-error.tsx`; it names no brand, so one image covers all modes | 375 | 14.50 |

**Findings, not passes.** Nothing was fixed here.

| File | Shows | Width | Contrast |
|---|---|---|---|
| [error-tenant-terraoi-375.png](error-tenant-terraoi-375.png) | `(tenant)/error.tsx` in the shell, terraoi | 375 | 4.26 |
| [not-found-tenant-terraoi-375.png](not-found-tenant-terraoi-375.png) | `(tenant)/not-found.tsx` in the shell, terraoi | 375 | 4.26 |
| [email-invite-terraoi-375.png](email-invite-terraoi-375.png) | invite email, terraoi | 375 | 3.42 |
| [email-invite-powered-375.png](email-invite-powered-375.png) | invite email, powered | 375 | 4.26 |
| [email-invite-customer-375.png](email-invite-customer-375.png) | invite email, customer | 375 | 4.26 |
| [email-knowledge-terraoi-375.png](email-knowledge-terraoi-375.png) | knowledge notification email, terraoi | 375 | 3.42 |
| [email-knowledge-powered-375.png](email-knowledge-powered-375.png) | knowledge notification email, powered | 375 | 4.26 |
| [email-knowledge-customer-375.png](email-knowledge-customer-375.png) | knowledge notification email, customer | 375 | 4.26 |
| [email-reset-terraoi-375.png](email-reset-terraoi-375.png) | password reset email, terraoi | 498 | 3.42 |
| [email-reset-powered-375.png](email-reset-powered-375.png) | password reset email, powered | 498 | 4.26 |
| [email-reset-customer-375.png](email-reset-customer-375.png) | password reset email, customer | 498 | 4.26 |
| [email-magic-link-terraoi-375.png](email-magic-link-terraoi-375.png) | magic link email, terraoi | 498 | 3.42 |
| [email-magic-link-powered-375.png](email-magic-link-powered-375.png) | magic link email, powered | 498 | 4.26 |
| [email-magic-link-customer-375.png](email-magic-link-customer-375.png) | magic link email, customer | 498 | 4.26 |

1. **The reset and magic-link emails scroll sideways** in every mode (498 px). The "copy this address" line
   prints the sign-in link, and a 43-character `state` value has no place to break. The template has no
   `overflow-wrap`. The other two emails have short links and fit.
2. **The email footer line is too faint** in every mode. It prints 12 px text in the brand's accent color,
   which the brand rules only hold to 3:1 because they treat it as non-text.
3. **The shell tagline in terraoi mode** is 4.26:1: white at 90% opacity on the platform teal.
4. **The email HTML has no viewport `meta` tag.** Opened as a page in a mobile browser it lays out about
   980 px wide. The images show it in a 375 px wide pane, as a mail app that sets its own width would.

**What is real and what stands in.** The pages, the tenant layout, `loadTenantBrand`, `emailBrandFields` and
`renderEmail` are the code at that commit, unchanged. Around them:

- The brand row comes from a loopback stub of `load_public_brand`. For terraoi it returns no row, so the
  loader answers with the platform brand; an email cannot be rendered for a platform host.
- Four temporary routes, deleted afterwards and never committed, throw, call `notFound()` or return the
  email HTML.
- The Company1 logo bytes, and the platform logo in emails, are supplied to the browser by the script. The
  `/brand-assets` route is not exercised.
- The `next dev` badge is removed before each image.
- The `state` and `code` in the links are synthetic, at the length of `randomToken()` and a UUID.
- Reset and magic-link mail is still sent by GoTrue, so those two templates are not what a user gets today.

**Not covered here.** No real mail app or delivered message (that is staging evidence,
[#396](https://github.com/TerraOI/TerraOI/issues/396)), and not the signed-in "No access" page, which needs a
session and a database.

### Commands

Save the three files below in a folder outside the repository (`$CAP`), then from the repository root, in
Git Bash:

```bash
pnpm install --frozen-lockfile
node scripts/copy-brand-kit.mjs
bash "$CAP/install-routes.sh"
node "$CAP/capture.mjs" docs/evidence/T-204 4540
rm -r "src/app/(tenant)/capture" src/app/capture
git diff AGENTS.md   # `next dev` appends its own block to this file; drop it, do not commit it
```

Chrome runs headless, as above, at width 375, height 812, scale 2. Pages use `mobile: true`; emails use
`mobile: false` because of finding 4.

<details>
<summary><code>preload.cjs</code></summary>

```js
// Gives plain `next dev` the two Worker bindings the brand reader uses, pointed at the loopback stub.
globalThis[Symbol.for("__cloudflare-context__")] = {
  env: { SUPABASE_URL: process.env.CAPTURE_STUB, SUPABASE_ANON_KEY: "sb_publishable_synthetic" }, ctx: {}, cf: {},
};
```

</details>

<details>
<summary><code>install-routes.sh</code></summary>

```bash
# usage: install-routes.sh  (from the repository root; remove with: rm -r "src/app/(tenant)/capture" src/app/capture)
mkdir -p "src/app/(tenant)/capture/error" "src/app/(tenant)/capture/missing" src/app/capture/global src/app/capture/email
cat > "src/app/(tenant)/capture/error/page.tsx" <<'T'
export const dynamic = "force-dynamic";
export default function Page() { throw new Error("synthetic capture failure"); }
T
cat > "src/app/(tenant)/capture/missing/page.tsx" <<'T'
import { notFound } from "next/navigation";
export const dynamic = "force-dynamic";
export default function Page() { notFound(); }
T
cat > src/app/capture/global/page.tsx <<'T'
export const dynamic = "force-dynamic";
export default function Page() { throw new Error("synthetic capture failure"); }
T
cat > src/app/capture/email/route.ts <<'T'
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { emailBrandFields, type EmailSurface } from "@/platform/notifications/email-branding";
import { renderEmail } from "@/platform/notifications/email-templates";
export const dynamic = "force-dynamic";
// Synthetic, at production length: a 32-byte base64url nonce and a UUID code.
const linkParams = { state: "q7Zk0mWv3TnXb8RfLc2HsYd5GpJu9AeKo1NiVx4Mw6E", code: "4c000000-0000-4000-8000-0000000000c1" };
export async function GET(request: Request) {
  const surface = new URL(request.url).searchParams.get("surface") as EmailSurface;
  const host = process.env.TERRAOI_DEV_HOST!;
  const { brand } = await loadTenantBrand({ host, readSource: brandSourceReader(getCloudflareContext().env as BrandSourceEnv) });
  const fields = emailBrandFields(brand, surface, host);
  const { html, fallback } = renderEmail(surface, fields, surface === "reset" || surface === "magicLink" ? { linkParams } : {});
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "x-capture-mode": `${fields.mode} fallback=${fallback}` } });
}
T
```

</details>

<details>
<summary><code>capture.mjs</code></summary>

```js
// usage: node capture.mjs <out-dir> <port>   (from the repository root, temporary routes in place)
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [out, port] = [process.argv[2], Number(process.argv[3])];
const here = path.dirname(fileURLToPath(import.meta.url));
const base = `http://localhost:${port}`;
const chromePath = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="32" viewBox="0 0 128 32"><rect width="32" height="32" rx="6" fill="#183B66"/><text x="40" y="22" font-family="Arial,sans-serif" font-size="16" font-weight="600" fill="#17252B">Company1</text></svg>`;

// Loopback stand-in for PostgREST: one synthetic Company1 brand row in the mode being captured, or no row
// for terraoi, which makes the real loader answer with the platform brand.
let mode = "customer";
const stub = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (mode === "terraoi" || req.url !== "/rest/v1/rpc/load_public_brand") return res.end("[]");
  res.end(JSON.stringify([{
    mode, display_name: "Company1", descriptor: "Operational Intelligence", tagline: "Your operational workspace.",
    primary_color: "#183B66", on_primary_color: "#FFFFFF", accent_color: "#637D99",
    logo_path: "1/company1-logo.svg", logo_bytes: LOGO.length, favicon_path: null, favicon_bytes: null,
    support_label: "Contact your workspace administrator", support_url: null, report_owner: "Company1",
    email_sender_name: "Company1 Workspace", document_prefix: "C1OPS", show_powered_by: mode === "powered",
  }]));
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));

const killTree = (p) => { try { process.platform === "win32" ? execFileSync("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore" }) : p.kill(); } catch {} };
async function startNext() {
  const p = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(port)], {
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, TERRAOI_DEV_HOST: "company1.terraoi.app", CAPTURE_STUB: `http://127.0.0.1:${stub.address().port}`,
      NODE_OPTIONS: `--require ${path.join(here, "preload.cjs").replaceAll("\\", "/")}` },
  });
  for (let i = 0; i < 120; i++) { try { await fetch(`${base}/api/health`); return p; } catch { await sleep(1000); } }
  throw new Error("next dev did not start");
}

const cdpPort = port + 1;
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), "cap-"))}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${cdpPort}/json/version`); break; } catch { await sleep(500); } }

const MEASURE = `(() => {
  const lum = (c) => { const f = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
  const rgb = (s) => (s.match(/[\\d.]+/g) ?? []).map(Number);
  const bgOf = (e) => { for (; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length === 3 || c[3] > 0) return c.slice(0, 3); } return [255, 255, 255]; };
  let min = null; const past = [], clipped = [];
  for (const e of document.body.querySelectorAll("*")) {
    if (e.closest("nextjs-portal,script,style,title")) continue;
    const own = [...e.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own.length || !e.getClientRects().length) continue;
    for (const n of own) { const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect(); if (b.right > innerWidth || b.left < 0) past.push(e.tagName + " right=" + Math.round(b.right)); }
    const s = getComputedStyle(e);
    if (s.overflow !== "visible" && (e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight)) clipped.push(e.tagName);
    const bg = bgOf(e); let op = 1; for (let p = e; p; p = p.parentElement) op *= Number(getComputedStyle(p).opacity);
    const fg = rgb(s.color).slice(0, 3).map((v, i) => v * op + bg[i] * (1 - op));
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x); const ratio = (a + 0.05) / (b + 0.05);
    if (!min || ratio < min.ratio) min = { ratio: Math.round(ratio * 100) / 100, text: e.textContent.trim().slice(0, 40), size: s.fontSize };
  }
  const text = document.body.innerText;
  return { innerWidth, scrollWidth: document.documentElement.scrollWidth, height: Math.max(document.querySelector("h1") ? innerHeight : 0, Math.ceil(document.body.getBoundingClientRect().height)), title: document.title, h1: document.querySelector("h1")?.textContent ?? null,
    images: [...document.images].map((i) => i.naturalWidth > 0), powered: /Powered by TerraOI/.test(text), provider: /terraoi/i.test(text.replaceAll(/[a-z0-9.-]*terraoi\\.app/g, "")), past, clipped, minContrast: min };
})()`;

const reloads = [];
async function capture(url, file, mobile) {
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const waiting = new Map();
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); return m.error ? no(new Error(m.error.message)) : ok(m.result); }
    if (m.method !== "Fetch.requestPaused") return;
    // Logos come from here or the kit; any other https request is refused, so nothing leaves the machine.
    const { requestId, request } = m.params; const p = new URL(request.url).pathname;
    const body = p.startsWith("/brand-assets/") ? LOGO : p.startsWith("/brand/") ? readFileSync(`public${p}`) : null;
    if (body === null) send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    else send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "image/svg+xml" }], body: Buffer.from(body).toString("base64") });
  };
  await send("Page.enable"); await send("Page.bringToFront"); await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/brand-assets/*" }, { urlPattern: "https://*" }] });
  await send("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 2, mobile });
  await send("Page.navigate", { url });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  for (let i = 0; !(await evaluate("document.readyState === 'complete' && document.body.innerText.trim().length > 0")); i++) {
    // The first visit to a route on a cold dev server can stay blank until its client code is compiled.
    if (i === 60) throw new Error("blank page: " + url);
    if (i % 20 === 19) { reloads.push(url); await send("Page.reload"); }
    await sleep(500);
  }
  await sleep(3000);
  await evaluate("document.fonts.ready.then(() => { document.querySelectorAll('nextjs-portal').forEach((e) => e.remove()); return 1; })");
  const m = await evaluate(MEASURE);
  if (file) {
    const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: 375, height: m.height, scale: 1 } });
    writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
  }
  ws.close(); await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tab.id}`);
  return m;
}

const results = {};
let next;
try {
  next = await startNext();
  for (mode of ["terraoi", "powered", "customer"]) {
    const pages = { "error-tenant": "/capture/error", "not-found-tenant": "/capture/missing", "not-found-root": "/no-such-page", ...(mode === "terraoi" ? { "error-global": "/capture/global" } : {}) };
    for (const [name, url] of Object.entries(pages)) {
      const file = name === "error-global" ? "error-global-375.png" : `${name}-${mode}-375.png`;
      results[file] = await capture(base + url, file, true);
    }
    for (const [name, surface] of [["invite", "invite"], ["reset", "reset"], ["magic-link", "magicLink"], ["knowledge", "knowledge"]]) {
      const url = `${base}/capture/email?surface=${surface}`;
      const file = `email-${name}-${mode}-375.png`;
      const served = (await fetch(url)).headers.get("x-capture-mode");
      const phone = await capture(url, null, true);
      results[file] = { served, ...(await capture(url, file, false)), noViewportMeta: phone.innerWidth };
    }
  }
} finally {
  if (next) killTree(next);
  killTree(chrome); stub.close();
  writeFileSync(path.join(here, "results.json"), JSON.stringify(results, null, 1));
}
console.log("reloads", reloads);
for (const [f, m] of Object.entries(results)) console.log(f, JSON.stringify(m));
process.exit(0);
```

</details>
