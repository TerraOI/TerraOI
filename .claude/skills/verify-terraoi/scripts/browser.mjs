// Headless Chrome over its DevTools protocol, with real mouse and keyboard input. No dependencies.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { TURNSTILE_HOST } from "./shared.mjs";

// next dev's hot updates can tell a page to reload, over and over after a host switch on a warm .next, which
// wipes a form mid-journey. Users never get them, so they are dropped; each goto() loads the current code.
const NO_HOT_UPDATES = `window.WebSocket = class extends WebSocket {
  constructor(...args) {
    super(...args);
    this.addEventListener("message", (e) => { if (typeof e.data === "string" && /^\\{"type":"(reloadPage|turbopack-message)"/.test(e.data)) e.stopImmediatePropagation(); });
  }
};`;

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export function chromePath() {
  const found = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium",
  ].find((file) => file && existsSync(file));
  if (!found) throw new Error("no Chrome found: set CHROME to its path");
  return found;
}

export async function openBrowser({ host, port }, { width = 1280, height = 900 } = {}) {
  const profile = mkdtempSync(path.join(tmpdir(), "verify-terraoi-"));
  const chrome = spawn(chromePath(), [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    // The certificate is made at launch, and every other name fails to resolve. Host rules do not apply to names
    // handed to a proxy, so without --no-proxy-server a machine that has one could reach the live site.
    "--ignore-certificate-errors", "--no-proxy-server",
    `--host-resolver-rules=MAP ${host}:443 127.0.0.1:${port},MAP ${TURNSTILE_HOST}:443 127.0.0.1:${port},MAP * ~NOTFOUND,EXCLUDE 127.0.0.1`,
    "about:blank",
  ], { stdio: "ignore" });
  const gone = new Promise((ok) => chrome.once("exit", ok));

  const close = async () => {
    await Promise.race([send("Browser.close").catch(() => {}), gone]);
    await Promise.race([gone, sleep(5000)]);
    if (chrome.exitCode === null) chrome.kill();
    await Promise.race([gone, sleep(2000)]);
    // Windows can hold a file for a while after Chrome ends. A leftover profile must not fail a journey.
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { console.log(`could not delete ${profile}: delete it later`); }
  };

  let send = async () => {};
  // An interrupted run still ends its Chrome and deletes the profile.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => close().finally(() => process.exit(130)));
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    for (let i = 0; !existsSync(portFile) || !readFileSync(portFile, "utf8").includes("\n"); i++) {
      if (i > 150) throw new Error("Chrome did not start");
      await sleep(100);
    }
    const debugPort = readFileSync(portFile, "utf8").split("\n")[0];
    const tab = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t) => t.type === "page");
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });

    let id = 0;
    const waiting = new Map();
    const responses = []; // documents, fetches and form posts to the app
    const requested = [];
    const errors = [];
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) {
        const { ok, no } = waiting.get(m.id) ?? {};
        if (!waiting.delete(m.id)) return;
        return m.error ? no(new Error(m.error.message)) : ok(m.result);
      }
      if (m.method === "Network.requestWillBeSent") requested.push(m.params.request.url);
      if (m.method === "Network.requestWillBeSent" && m.params.redirectResponse) responses.push({ url: m.params.redirectResponse.url, status: m.params.redirectResponse.status });
      if (m.method === "Network.responseReceived" && ["Document", "Fetch"].includes(m.params.type)) responses.push({ url: m.params.response.url, status: m.params.response.status });
      if (m.method === "Page.frameRequestedNavigation" && m.params.reason === "reload") errors.push("the page reloaded itself");
      // What the page's own Content-Security-Policy blocked (#900). A journey that provokes it empties `errors`.
      if (m.method === "Audits.issueAdded" && m.params.issue.code === "ContentSecurityPolicyIssue") {
        const { violatedDirective, blockedURL } = m.params.issue.details.contentSecurityPolicyIssueDetails;
        errors.push(`the script policy blocked ${blockedURL ?? "inline code"} (${violatedDirective})`);
      }
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    };
    // Bounded: a call into a page that is being replaced may never be answered. Page.navigate waits for the
    // first byte, which on a cold route includes compiling it.
    send = (method, params = {}) => new Promise((ok, no) => {
      const call = ++id;
      const timer = setTimeout(() => { waiting.delete(call); no(new Error(`${method} was not answered`)); }, method === "Page.navigate" ? 90_000 : 10_000);
      const done = (then) => (value) => { clearTimeout(timer); then(value); };
      waiting.set(call, { ok: done(ok), no: done(no) });
      ws.send(JSON.stringify({ id: call, method, params }));
    });
    for (const domain of ["Page", "Network", "Runtime", "DOM", "Accessibility", "Audits"]) await send(`${domain}.enable`);
    await send("Page.addScriptToEvaluateOnNewDocument", { source: NO_HOT_UPDATES });
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });

    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    /** Polls `check` until it is truthy; a page that is navigating counts as "not yet". */
    const until = async (what, check, seconds = 60) => {
      for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150)) {
        const value = await Promise.resolve().then(check).catch(() => null);
        if (value) return value;
      }
      throw new Error(`timed out waiting for ${what}; page says: ${(await text().catch(() => "?")).slice(0, 400)}`);
    };
    const text = () => evaluate("document.body.innerText");
    /** Loaded, and React has attached its handlers, so a click is not lost. */
    const settled = () => until("the page to be interactive", () => evaluate(`document.readyState === "complete" && document.body.innerText.trim() !== "" &&
      [...document.querySelectorAll("button, form")].every((e) => Object.keys(e).some((k) => k.startsWith("__reactProps")))`));
    /** The one element with this accessibility role and exact accessible name. */
    const find = (role, name) => until(`${role} "${name}"`, async () => {
      const { root } = await send("DOM.getDocument", { depth: 0 });
      const { nodes } = await send("Accessibility.queryAXTree", { nodeId: root.nodeId, role, accessibleName: name });
      const shown = nodes.filter((n) => !n.ignored);
      return shown.length === 1 && { backendNodeId: shown[0].backendDOMNodeId, properties: Object.fromEntries((shown[0].properties ?? []).map((p) => [p.name, p.value.value])) };
    }, 15);

    return {
      responses, requested, errors, evaluate, until, text, find, close, settled,
      async goto(pathname) { await send("Page.navigate", { url: `https://${host}${pathname}` }); await settled(); },
      url: () => evaluate("location.href"),
      waitForText: (wanted) => until(`text "${wanted}"`, async () => (await text()).includes(wanted)),
      async click(role, name) {
        // Looked up again if React replaced the element between finding it and measuring it.
        const [x1, y1, , , x2, y2] = await until(`${role} "${name}" to be clickable`, async () => {
          const { backendNodeId } = await find(role, name);
          await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
          return (await send("DOM.getContentQuads", { backendNodeId })).quads[0];
        }, 30);
        const at = { x: (x1 + x2) / 2, y: (y1 + y2) / 2, button: "left", clickCount: 1 };
        await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
      },
      /** Replaces the field's value by typing into it. */
      async fill(name, value) {
        const { backendNodeId } = await find("textbox", name);
        await send("DOM.focus", { backendNodeId });
        await evaluate("document.activeElement.select()");
        await send("Input.insertText", { text: value });
      },
      /** One real key press, to wherever the focus is. */
      async press(key) {
        const known = { Tab: { windowsVirtualKeyCode: 9 }, Enter: { windowsVirtualKeyCode: 13, text: "\r" } }[key];
        if (!known) throw new Error(`press() knows Tab and Enter, not ${key}`);
        await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, ...known });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: known.windowsVirtualKeyCode });
      },
      /** Types into the focused field. */
      type: (value) => send("Input.insertText", { text: value }),
      async screenshot(file) {
        const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        writeFileSync(file, Buffer.from(data, "base64"));
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
