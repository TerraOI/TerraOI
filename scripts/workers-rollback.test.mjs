// T-404 acceptance test 3 (rollback rehearsal) and the failure half of test 7, written first.
//
// §17.2's rollback rule, as the packet states it: "Rollback is an app artifact plus an index
// generation, never 'the last deploy'." So this module never guesses a target: it lists versions, and a
// rollback names one that is on that list.
//
// Scope of what runs here: the command is *built and asserted*, never executed against an account. The
// packet limits execution to `--env staging`, plan §20.8 keeps production writes from a development
// machine, and CI has no Cloudflare credentials for a production Worker anyway. `exec` is injected for
// exactly that reason — the tests run with a fake, so a real deploy cannot happen by accident in a test.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertEnvironmentAllowed,
  assertVersionId,
  execWrangler,
  formatCommand,
  listVersions,
  parseDeploymentsList,
  recentVersions,
  resolveWranglerBin,
  rollbackCommand,
  rollbackVersion,
  servingVersionId,
  workerTarget,
} from "./workers-rollback.mjs";

// Fixture rebuilt from wrangler 4.157.0 `deployments list --json` shape (see workers-sdk
// packages/wrangler/src/__tests__/versions/deployments/deployments.list.test.ts): a top-level
// array of `{ id, created_on, source, strategy, versions: [{ version_id, percentage }] }`.
// Timestamps are on the deployment; versions do not carry created_on or git revision here.
// Every value is synthetic; version ids are UUID-shaped, not real. This fixture is hand-written to
// that shape, not captured from a real account: no `deployments list` output has been recorded yet
// (Round 2's note; docs/runbooks/rollback.md says the same until one real listing is in the register).
const LIST = JSON.stringify([
  {
    id: "d-00000000-0000-4000-8000-000000000001",
    created_on: "2026-11-13T10:00:00.000000Z",
    source: "wrangler",
    strategy: "percentage",
    versions: [{ version_id: "a1000000-0000-4000-8000-000000000001", percentage: 100 }],
  },
  {
    id: "d-00000000-0000-4000-8000-000000000002",
    created_on: "2026-11-14T10:00:00.000000Z",
    source: "wrangler",
    strategy: "percentage",
    versions: [{ version_id: "a2000000-0000-4000-8000-000000000002", percentage: 100 }],
  },
  {
    id: "d-00000000-0000-4000-8000-000000000003",
    created_on: "2026-11-15T10:00:00.000000Z",
    source: "wrangler",
    strategy: "percentage",
    versions: [{ version_id: "a3000000-0000-4000-8000-000000000003", percentage: 100 }],
  },
]);

function fakeExec(output = LIST) {
  const calls = [];
  return {
    calls,
    run: (...args) => {
      calls.push(args);
      return output;
    },
  };
}

describe("listing versions (wrangler 4.157 deployments list --json)", () => {
  it("reads version ids and deployment timestamps from the real top-level array shape", () => {
    const exec = fakeExec();
    const versions = listVersions({ exec: exec.run, wranglerBin: "wrangler" }, "staging");
    expect(exec.calls).toEqual([["wrangler", "deployments", "list", "--env", "staging", "--json"]]);
    expect(versions.map((v) => v.versionId)).toEqual([
      "a3000000-0000-4000-8000-000000000003",
      "a2000000-0000-4000-8000-000000000002",
      "a1000000-0000-4000-8000-000000000001",
    ]);
    expect(versions[0].createdOn).toBe("2026-11-15T10:00:00.000000Z");
    expect(servingVersionId(versions)).toBe("a3000000-0000-4000-8000-000000000003");
  });

  it("keeps the newest first and defaults to the depth the runbook records", () => {
    const exec = fakeExec();
    const versions = listVersions({ exec: exec.run, wranglerBin: "wrangler" }, "staging");
    expect(recentVersions(versions).map((v) => v.versionId)).toHaveLength(3);
    expect(recentVersions(versions, 2)).toHaveLength(2);
  });

  it("refuses to list an environment it has never heard of, rather than returning nothing", () => {
    const exec = fakeExec("[]");
    expect(() => listVersions({ exec: exec.run, wranglerBin: "wrangler" }, "stageing")).toThrowError(/unknown environment/);
    expect(exec.calls).toEqual([]);
  });

  it("refuses an empty listing for a known environment (zero evidence is not success)", () => {
    const exec = fakeExec("[]");
    expect(() => listVersions({ exec: exec.run, wranglerBin: "wrangler" }, "staging")).toThrowError(/empty listing/);
  });

  it("refuses a non-array JSON body for a known environment", () => {
    expect(() => parseDeploymentsList(JSON.stringify({ deployments: [] }), "staging")).toThrowError(/unreadable listing/);
  });
});

describe("choosing a rollback target", () => {
  it("builds wrangler 4 rollback arguments, never as a shell string", () => {
    expect(rollbackCommand({ env: "staging", versionId: "a2000000-0000-4000-8000-000000000002" })).toEqual([
      "wrangler",
      "rollback",
      "a2000000-0000-4000-8000-000000000002",
      "--env",
      "staging",
      "--message",
      "TerraOI runbook rollback (named version id)",
      "--yes",
    ]);
  });

  it("refuses a version id that is not one wrangler would have printed", () => {
    for (const bad of ["", "latest", "current", "a2000000", "--env staging", "a2000000-0000-4000-8000-00000000000x"]) {
      expect(() => assertVersionId(bad), bad).toThrowError(/version id/);
    }
  });

  it("refuses to roll back to a version that is not on the listing", () => {
    const exec = fakeExec();
    expect(() =>
      rollbackVersion({ exec: exec.run, wranglerBin: "wrangler" }, { env: "staging", versionId: "b9000000-0000-4000-8000-000000000009", dryRun: false }),
    ).toThrowError(/not among the listed versions/);
    expect(exec.calls.map((call) => call.slice(0, 3))).toEqual([["wrangler", "deployments", "list"]]);
  });

  it("refuses to roll back to the version already serving, because that deploy would look like a fix", () => {
    const exec = fakeExec();
    expect(() =>
      rollbackVersion({ exec: exec.run, wranglerBin: "wrangler" }, { env: "staging", versionId: "a3000000-0000-4000-8000-000000000003", dryRun: false }),
    ).toThrowError(/already serving/);
    expect(exec.calls.map((call) => call.slice(0, 3))).toEqual([["wrangler", "deployments", "list"]]);
  });

  it("refuses production unless the caller names the owner-only escape explicitly", () => {
    expect(() => assertEnvironmentAllowed("production")).toThrowError(/owner-only/);
    expect(() => assertEnvironmentAllowed("production", { allowProduction: true })).not.toThrow();
    expect(() => assertEnvironmentAllowed("staging")).not.toThrow();
  });
});

describe("which Worker a rollback targets (Round 3 B5)", () => {
  // Two Workers deploy: the web Worker (wrangler.jsonc, terraoi-web / terraoi-web-staging) and the
  // extraction Worker (workers/wrangler.jsonc, terraoi-extraction / terraoi-extraction-staging). A
  // rollback that does not say which one it is aimed at rolls back whichever config wrangler finds.
  it("defaults to the web Worker, with no --config, exactly as before", () => {
    expect(workerTarget("web")).toEqual({ worker: "web", configArgs: [], environments: ["staging", "production"] });
    const exec = fakeExec();
    listVersions({ exec: exec.run, wranglerBin: "wrangler" }, "staging");
    expect(exec.calls).toEqual([["wrangler", "deployments", "list", "--env", "staging", "--json"]]);
  });

  it("aims both the listing and the rollback at workers/wrangler.jsonc for the extraction Worker", () => {
    const exec = fakeExec();
    const r = rollbackVersion(
      { exec: exec.run, wranglerBin: "wrangler" },
      { worker: "extraction", env: "staging", versionId: "a2000000-0000-4000-8000-000000000002", dryRun: false },
    );
    expect(exec.calls[0]).toEqual(["wrangler", "deployments", "list", "--config", "workers/wrangler.jsonc", "--env", "staging", "--json"]);
    expect(r.command).toEqual([
      "wrangler",
      "rollback",
      "a2000000-0000-4000-8000-000000000002",
      "--config",
      "workers/wrangler.jsonc",
      "--env",
      "staging",
      "--message",
      "TerraOI runbook rollback (named version id)",
      "--yes",
    ]);
    expect(exec.calls[1]).toEqual(r.command);
  });

  it("refuses production for the extraction Worker, whose config declares no env.production", () => {
    // workers/wrangler.jsonc has only env.staging; its production Worker is the top level. Passing
    // `--env production` there would not mean what it says, so the helper refuses before any call.
    const exec = fakeExec();
    expect(() =>
      rollbackVersion(
        { exec: exec.run, wranglerBin: "wrangler" },
        { worker: "extraction", env: "production", allowProduction: true, versionId: "a2000000-0000-4000-8000-000000000002" },
      ),
    ).toThrowError(/unknown environment/);
    expect(exec.calls).toEqual([]);
  });

  it("refuses a Worker name it does not know, before reading any listing", () => {
    expect(() => workerTarget("extractor")).toThrowError(/unknown worker/);
    const exec = fakeExec();
    expect(() => listVersions({ exec: exec.run, wranglerBin: "wrangler", worker: "terraoi-web" }, "staging")).toThrowError(/unknown worker/);
    expect(exec.calls).toEqual([]);
  });
});

describe("dry-run is the default, and the default is what the packet rehearses", () => {
  it("prints the command and touches nothing", () => {
    const exec = fakeExec();
    const r = rollbackVersion({ exec: exec.run, wranglerBin: "wrangler" }, { env: "staging", versionId: "a2000000-0000-4000-8000-000000000002" });
    expect(r.dryRun).toBe(true);
    expect(r.command).toEqual([
      "wrangler",
      "rollback",
      "a2000000-0000-4000-8000-000000000002",
      "--env",
      "staging",
      "--message",
      "TerraOI runbook rollback (named version id)",
      "--yes",
    ]);
    expect(exec.calls.map((call) => call.slice(0, 3))).toEqual([["wrangler", "deployments", "list"]]);
  });

  it("executes once, with exactly the printed arguments, when asked to", () => {
    const exec = fakeExec();
    const r = rollbackVersion({ exec: exec.run, wranglerBin: "wrangler" }, { env: "staging", versionId: "a1000000-0000-4000-8000-000000000001", dryRun: false });
    expect(r.dryRun).toBe(false);
    expect(exec.calls).toHaveLength(2);
    expect(exec.calls[1]).toEqual(r.command);
  });

  it("carries no credential material in the arguments it builds (AGENTS §4.6)", () => {
    const command = rollbackCommand({ env: "staging", versionId: "a1000000-0000-4000-8000-000000000001" });
    expect(command.join(" ")).not.toMatch(/token|secret|password|:\/\//i);
  });
});

// A real child process, but never the real wrangler: the script is copied into a temp "repository" whose
// node_modules holds a fake `wrangler` package that only records its argv. Windows is where this broke
// (`shell: true` joined the arguments into one unquoted cmd.exe line); the same cases run on POSIX.
describe("what reaches the child process, and what the operator pastes", { timeout: 60_000 }, () => {
  const VERSION = "a2000000-0000-4000-8000-000000000002";
  const ROLLBACK = ["rollback", VERSION, "--env", "staging", "--message", "TerraOI runbook rollback (named version id)", "--yes"];
  const LISTING = ["deployments", "list", "--env", "staging", "--json"];
  let root;
  let script;
  let fakeBin;
  let callsFile;

  beforeAll(() => {
    // The space and the apostrophe are deliberate: a checkout path may hold either.
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "terraoi o'rollback ")));
    script = join(root, "scripts", "workers-rollback.mjs");
    fakeBin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
    callsFile = join(root, "calls.jsonl");
    const shims = join(root, "node_modules", ".bin");
    for (const dir of [dirname(script), dirname(fakeBin), shims]) mkdirSync(dir, { recursive: true });
    copyFileSync(fileURLToPath(new URL("./workers-rollback.mjs", import.meta.url)), script);
    writeFileSync(
      fakeBin,
      `const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
console.log(args[0] === "deployments" ? ${JSON.stringify(LIST)} : "fake rollback done");
`,
    );
    // The .bin shims a package manager installs, so a return to them is tested against the fake too.
    writeFileSync(join(shims, "wrangler.CMD"), `@"${process.execPath}" "%~dp0\\..\\wrangler\\bin\\wrangler.js" %*\r\n`);
    writeFileSync(join(shims, "wrangler"), `#!/bin/sh\nexec "${process.execPath}" "${fakeBin}" "$@"\n`);
    chmodSync(join(shims, "wrangler"), 0o755);
  });
  beforeEach(() => rmSync(callsFile, { force: true }));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const calls = () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  // PATH is emptied so that nothing but the fake can be found, whatever the script does.
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: "" } });

  it("--execute hands the version id and the whole message over as single arguments", () => {
    const run = cli("--env", "staging", "--to", VERSION, "--execute");
    expect(calls()).toEqual([LISTING, ROLLBACK]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("fake rollback done");
  });

  it("prints a dry-run command that a shell runs back into the same arguments", () => {
    const run = cli("--env", "staging", "--to", VERSION);
    expect(run.status).toBe(0);
    expect(calls()).toEqual([LISTING]);
    const line = /^dry-run, nothing executed: (.+)$/m.exec(run.stdout)?.[1] ?? "";
    expect(line).toMatch(/^node /);
    expect(line).toContain(fakeBin); // never run a line that is not aimed at the fake

    rmSync(callsFile);
    const [shell, ...args] =
      process.platform === "win32"
        ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(line, "utf16le").toString("base64")]
        : ["bash", "-c", line];
    execFileSync(shell, args, { cwd: root, stdio: "pipe" });
    expect(calls()).toEqual([ROLLBACK]);
  });

  it("still refuses production without --allow-production, before any child process", () => {
    const run = cli("--env", "production", "--to", VERSION, "--execute");
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/owner-only/);
    expect(calls()).toEqual([]);
  });

  it("passes shell metacharacters in a message through untouched", () => {
    const wranglerBin = resolveWranglerBin(dirname(script));
    expect(wranglerBin).toBe(fakeBin);
    const messages = ['say "hi" & echo pwned', "100% %PATH% ^caret^", "it's $HOME `id` $(id) | x > y; z", "ends in a backslash \\", ""];
    for (const message of messages) {
      execWrangler(...rollbackCommand({ env: "staging", versionId: VERSION, message, wranglerBin }));
    }
    expect(calls()).toEqual(messages.map((message) => ROLLBACK.with(5, message)));
  });

  it("quotes only what both shells read the same way, and says so when there is no such form", () => {
    expect(formatCommand(["wrangler", "--env", "staging", "a b & 100% ^ $HOME"])).toBe("wrangler --env staging 'a b & 100% ^ $HOME'");
    expect(formatCommand(["wrangler", "it's late"])).toBe(`wrangler "it's late"`);
    for (const unshared of ['say "hi"', "it's $HOME", "two\nlines", "curly \u2019 quote", "ends in \\", ""]) {
      expect(formatCommand(["wrangler", unshared]), unshared).toBe(`(not pasteable, argument list) ${JSON.stringify(["wrangler", unshared])}`);
    }
  });
});
