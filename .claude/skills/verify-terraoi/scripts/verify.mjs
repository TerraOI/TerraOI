#!/usr/bin/env node
// usage: node .claude/skills/verify-terraoi/scripts/verify.mjs launch [--host H] [--brand powered|customer|terraoi]
//                                                              doctor | run <journey> | stop
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { chromePath, openBrowser } from "./browser.mjs";
import { STATE_FILE, TENANT_HOST, WORK_DIR, appRequest, control, root } from "./shared.mjs";

const { positionals: [command, target], values } = parseArgs({
  allowPositionals: true,
  options: { host: { type: "string", default: TENANT_HOST }, brand: { type: "string", default: "powered" } },
});
const fail = (message) => { console.error(message); process.exit(1); };
const readState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : null);

async function launch() {
  const old = readState();
  if (old && (await control(old, "status").catch(() => null))) fail(`already running (pid ${old.pid}, https://${old.host}): use it, or stop it first`);
  rmSync(STATE_FILE, { force: true });
  if (!["powered", "customer", "terraoi"].includes(values.brand)) fail("--brand is powered, customer or terraoi");
  const { serve } = await import("./server.mjs");
  await serve(values);
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

/** Read-only. Prints one line per check and returns the state only when all of them pass. */
async function doctor() {
  const state = readState();
  if (!state) fail("FAIL not running: no state file. Launch first.");
  const status = await control(state, "status").catch(() => null);
  const health = await appRequest(state, "/api/health").catch((error) => ({ status: error.message }));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const checks = [
    [`instance is ours (pid ${state.pid})`, status?.pid === state.pid],
    [`serves https://${state.host}, brand ${state.brand}`, status?.host === state.host && status?.brand === state.brand],
    [`/api/health answers terraoi-web (${health.status})`, health.status === 200 && JSON.parse(health.body).service === "terraoi-web"],
    [`launched at the checked-out commit ${head.slice(0, 8)}`, status?.commit === head],
    [`browser at ${chromePath()}`, true],
  ];
  for (const [label, ok] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  if (!checks.every(([, ok]) => ok)) fail("Not worth driving: stop it (or end its task) and launch again.");
  return state;
}

async function run() {
  // A name from journeys/, or the path of a journey file written for one task.
  const file = [path.join(import.meta.dirname, "journeys", `${target}.mjs`), path.resolve(target ?? "")].find((f) => f.endsWith(".mjs") && existsSync(f));
  if (!file) fail("run needs a journey name or a .mjs path");
  const state = await doctor();
  const journey = await import(pathToFileURL(file).href);
  if (journey.host !== state.host) fail(`this journey needs: launch --host ${journey.host}`);

  const dir = path.join(WORK_DIR, "evidence", `${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(file, ".mjs")}`);
  mkdirSync(dir, { recursive: true });
  // Written as it goes, so an interrupted run still says how far it got.
  const note = (line) => { appendFileSync(path.join(dir, "transcript.txt"), `${line}\n`); console.log(line); };
  note(`journey ${path.basename(file)} · https://${state.host} · brand ${state.brand} · commit ${state.commit}`);
  const dirty = execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" }).trimEnd();
  note(dirty ? `uncommitted changes:\n${dirty}` : "working tree clean");

  const before = (await control(state, "calls")).length;
  const backendCalls = async () => (await control(state, "calls")).slice(before);
  const page = await openBrowser(state, journey.viewport);
  let shots = 0;
  let failure = null;
  try {
    await journey.default({
      page, state, backendCalls,
      check(label, ok) { note(`${ok ? "PASS" : "FAIL"} ${label}`); if (!ok) throw new Error(`check failed: ${label}`); },
      async shot(name) { const png = `${String(++shots).padStart(2, "0")}-${name}.png`; await page.screenshot(path.join(dir, png)); note(`shot ${png} at ${await page.url()}`); },
    });
    if (page.errors.length) throw new Error(`errors in the page:\n${page.errors.join("\n")}`);
  } catch (error) {
    failure = error;
    note(`FAILED ${error.message}`);
    await page.screenshot(path.join(dir, "failure.png")).catch(() => {});
  } finally {
    writeFileSync(path.join(dir, "responses.json"), JSON.stringify(page.responses, null, 1));
    writeFileSync(path.join(dir, "backend-calls.json"), JSON.stringify(await backendCalls().catch(() => []), null, 1));
    await page.close();
    note(failure ? "RESULT failed" : "RESULT passed");
    console.log(`evidence ${dir}`);
  }
  if (failure) process.exit(1);
}

async function stop() {
  const state = readState();
  if (!state) return console.log("nothing to stop");
  if (!alive(state.pid)) {
    rmSync(STATE_FILE, { force: true });
    return console.log(`pid ${state.pid} had already ended; cleared its state file`);
  }
  await control(state, "stop").catch(() => fail(`pid ${state.pid} does not answer. End the launch task you started; do not kill by process name.`));
  console.log(`stopped pid ${state.pid}; evidence kept in ${path.join(WORK_DIR, "evidence")}`);
}

const commands = { launch, doctor, run, stop };
if (!commands[command]) fail("usage: verify.mjs launch [--host H] [--brand B] | doctor | run <journey> | stop");
await commands[command]();
