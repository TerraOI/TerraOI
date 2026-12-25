// T-116 (#297 D-7): what the preflight command prints and exits with for a list of deployed secrets.
// It runs the real command with synthetic lists; nothing here reaches wrangler or the network.
// #624: and what it exits with for the hosted email confirmation setting, over a stubbed fetch.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("check-release-preflight --hosted-auth (#624)", () => {
  const REF = "abcdefghijklmnopqrst";
  const AUTH_ENV = { SUPABASE_URL: `https://${REF}.supabase.co`, SUPABASE_ANON_KEY: SENTINEL };
  /** The real command, with `fetch` replaced before it starts. */
  function hosted(body, { env = AUTH_ENV, args = ["--env", "staging", "--hosted-auth"] } = {}) {
    const stub = `globalThis.fetch = async () => { console.log("STUB-CALLED"); return new Response(${JSON.stringify(JSON.stringify(body))}); };`;
    const base = { ...process.env };
    delete base.SUPABASE_URL;
    delete base.SUPABASE_ANON_KEY;
    const preload = `data:text/javascript,${encodeURIComponent(stub)}`;
    const r = spawnSync(process.execPath, ["--import", preload, "scripts/check-release-preflight.mjs", ...args], {
      cwd: root, env: { ...base, ...env }, encoding: "utf8",
    });
    const out = r.stdout + r.stderr;
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain(REF);
    return { code: r.status, out };
  }

  it("passes when the project requires confirmation", () => {
    const r = hosted({ mailer_autoconfirm: false });
    expect(r.code).toBe(0);
    expect(r.out).toContain("STUB-CALLED");
    expect(r.out).toContain('Hosted email confirmation for "staging": required.');
    expect(r.out).toContain('Release preflight passed for "staging"');
  });

  it("refuses with exit 1 when the project auto-confirms", () => {
    const r = hosted({ mailer_autoconfirm: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("hosted-auth-autoconfirm");
    expect(r.out).not.toContain("preflight passed");
  });

  it.each([
    ["the reply has no such field", {}, AUTH_ENV],
    ["the key is not set", { mailer_autoconfirm: false }, { SUPABASE_URL: AUTH_ENV.SUPABASE_URL }],
    ["the URL is not set", { mailer_autoconfirm: false }, { SUPABASE_ANON_KEY: SENTINEL }],
  ])("fails with exit 2 when %s", (_what, body, env) => {
    const r = hosted(body, { env });
    expect(r.code).toBe(2);
    expect(r.out).toContain("could not run: hosted email confirmation cannot be read");
    expect(r.out).not.toContain("preflight passed");
  });

  it("keeps exit 1 for a refused config when the setting is unreadable too, and shows both", () => {
    const r = hosted({}, { args: ["--env", "production", "--hosted-auth"] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("placeholder-in-target");
    expect(r.out).toContain("hosted email confirmation cannot be read");
  });

  it("says so, and sends nothing, when it was not asked to check", () => {
    const r = hosted({ mailer_autoconfirm: true }, { args: ["--env", "staging"] });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("STUB-CALLED");
    expect(r.out).toContain('Hosted email confirmation for "staging": NOT checked');
  });

  it("is asked for by the staging deploy and by the production release commands", () => {
    const text = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
    const step = text(".github/workflows/deploy-staging.yml").split(/^ {6}- /m).find((s) => s.startsWith("name: Release preflight (staging env)"));
    expect(step).toMatch(/run: node scripts\/check-release-preflight\.mjs --env staging --hosted-auth$/m);
    // The ref the schema push links to, so the project checked is the project deployed to.
    expect(step).toContain("SUPABASE_URL: https://${{ secrets.SUPABASE_STAGING_PROJECT_REF }}.supabase.co");
    expect(step).toContain("SUPABASE_ANON_KEY: ${{ secrets.SUPABASE_STAGING_ANON_KEY }}");
    const gate = text("docs/runbooks/production-release.md").split("# 2. the gate")[1].split("# 3.")[0];
    expect(gate).toMatch(/^node scripts\/check-release-preflight\.mjs --env production --hosted-auth$/m);
  });
});
