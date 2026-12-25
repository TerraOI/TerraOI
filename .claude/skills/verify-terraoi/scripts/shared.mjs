import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
/** Ignored by git (`.claude/*`). Evidence stays after `stop`. */
export const WORK_DIR = path.join(root, ".claude", "verify");
export const STATE_FILE = path.join(WORK_DIR, "state.json");

export const SITE_HOST = "terraoi.app";
export const TENANT_HOST = "company1.terraoi.app";
export const TURNSTILE_HOST = "challenges.cloudflare.com";
export const ORG_ID = "4c000000-0000-4000-8000-00000000000a";

/** One GET to the running app, on loopback, under its public name. */
export function appRequest({ host, port }, pathname) {
  return new Promise((ok, no) => {
    const req = https.get({ host: "127.0.0.1", port, path: pathname, servername: host, headers: { host }, rejectUnauthorized: false }, (res) => {
      let body = "";
      res.on("data", (part) => (body += part)).on("end", () => ok({ status: res.statusCode, headers: res.headers, body }));
    });
    req.setTimeout(90_000, () => req.destroy(new Error(`${pathname} timed out`))).on("error", no);
  });
}

/** The stand-in backend's control address; the token proves the instance is the one in the state file. */
export async function control(state, action) {
  const res = await fetch(`http://127.0.0.1:${state.backendPort}/__verify/${action}`, { headers: { "x-verify-token": state.token }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`control ${action} answered ${res.status}`);
  return res.json();
}
