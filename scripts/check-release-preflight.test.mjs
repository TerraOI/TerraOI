// T-116 (#297 D-7): what the preflight command prints and exits with for a list of deployed secrets.
// It runs the real command with synthetic lists; nothing here reaches wrangler or the network.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { providerSecrets } from "./release-preflight.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "toi-preflight-secrets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SENTINEL = "sentinel-value-never-printed";
const all = providerSecrets("terraoi-web");
const list = (names) => JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));

function run(args, input = "") {
  const r = spawnSync(process.execPath, ["scripts/check-release-preflight.mjs", ...args], { cwd: root, input, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}
const staging = (input) => run(["--env", "staging", "--secrets", "-"], input);

describe("check-release-preflight --secrets", () => {
  it("names each missing provider secret, and does not block the deploy", () => {
    const r = staging(list(all.filter((n) => n !== "TOI_CLAUDE_API_KEY")));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`1 of ${all.length} missing`);
    expect(r.out).toContain("- TOI_CLAUDE_API_KEY: ");
    expect(r.out).not.toContain("TOI_DEEPSEEK_API_KEY");
    expect(r.out).toContain('Release preflight passed for "staging" (terraoi-web).');
  });

  it("says none is missing only for a complete list, read from a file too", () => {
    const file = join(dir, "complete.json");
    writeFileSync(file, `\uFEFF${list(all)}`); // PowerShell's `>` writes a byte order mark
    const r = run(["--env", "staging", "--secrets", file]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("none missing");
  });

  it("reads stdin for --secrets=- as for --secrets - (#838 N1)", () => {
    const r = run(["--env", "staging", "--secrets=-"], list(all));
    expect(r.code).toBe(0);
    expect(r.out).toContain("none missing");
    expect(r.out).not.toContain("no --secrets list given");
  });

  it("checks the extraction Worker against its own list", () => {
    const r = run(["--env", "staging", "--config", "workers/wrangler.jsonc", "--secrets", "-"], "[]");
    expect(r.code).toBe(0);
    expect(r.out).toContain("(terraoi-extraction): 1 of 1 missing");
    expect(r.out).toContain("- TOI_WORKERS_AI_TOKEN: ");
  });

  it.each([
    ["no --secrets", ["--env", "staging"], ""],
    ["--secrets with no value", ["--env", "staging", "--secrets"], ""],
    ["a file that is not there", ["--env", "staging", "--secrets", join(dir, SENTINEL)], ""],
    ["empty input, as when wrangler failed", ["--env", "staging", "--secrets", "-"], ""],
    ["input that is not JSON", ["--env", "staging", "--secrets", "-"], SENTINEL],
    ["JSON of another shape", ["--env", "staging", "--secrets", "-"], JSON.stringify({ TOI_CLAUDE_API_KEY: SENTINEL })],
  ])("reports %s as could not check, never as none missing", (_what, args, input) => {
    const r = run(args, input);
    expect(r.code).toBe(0);
    expect(r.out).toContain("could not check");
    expect(r.out).not.toMatch(/\bmissing\b/);
    expect(r.out).not.toContain(SENTINEL);
  });

  it("never prints a value or an unexpected name from the list", () => {
    const entries = [{ name: "TOI_CLAUDE_API_KEY", type: "secret_text", text: SENTINEL }, { name: `${SENTINEL}-name` }];
    const r = staging(JSON.stringify(entries));
    expect(r.out).toContain(`${all.length - 1} of ${all.length} missing`);
    expect(r.out).not.toContain(SENTINEL);
  });

  it("still refuses a bad config with exit 1, and reports the secrets as well", () => {
    const r = run(["--env", "production", "--secrets", "-"], "[]");
    expect(r.code).toBe(1);
    expect(r.out).toContain('Release preflight refused "production"');
    expect(r.out).toContain(`${all.length} of ${all.length} missing`);
  });
});
