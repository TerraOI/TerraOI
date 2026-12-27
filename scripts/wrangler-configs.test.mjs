// #466: a bare `wrangler deploy` (no `--env`) must not be able to reach a production Worker.
//
// Wrangler deploys the config's top level when no `--env` is given. If the top-level `name` is a
// production Worker's name, that bare command overwrites production with the top-level bindings (no
// Hyperdrive, the local rate-limit namespace). So both configs keep a non-production `-dev` name at the
// top level, declare production only under `env.production`, and every scripted or documented deploy
// passes `--env`. These tests read the real files; nothing here talks to Cloudflare.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseJsonc } from "./release-preflight.mjs";

const repo = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const read = (p) => readFileSync(repo(p), "utf8");

// The two production Worker names (plan §17.2, T-404, ADR-0011). Hard-coded on purpose: if a config's
// env.production were renamed or dropped, the guard must still recognise these names at the top level.
const PRODUCTION_WORKERS = ["terraoi-web", "terraoi-extraction"];

const CONFIGS = {
  web: { path: "wrangler.jsonc", production: "terraoi-web" },
  extraction: { path: "workers/wrangler.jsonc", production: "terraoi-extraction" },
};

const parsed = Object.fromEntries(Object.entries(CONFIGS).map(([k, c]) => [k, parseJsonc(read(c.path))]));

describe.each(Object.entries(CONFIGS))("%s Worker config: the top level is not production", (key, { path, production }) => {
  const config = parsed[key];

  it(`${path}: the top-level name is not a production Worker name`, () => {
    expect(PRODUCTION_WORKERS, `bare \`wrangler deploy\` would target ${config.name}`).not.toContain(config.name);
    expect(config.name).toMatch(/-dev$/);
  });

  it(`${path}: production is an explicit env.production block named ${production}`, () => {
    expect(config.env?.production, "declare production under env.production, never at the top level").toBeTypeOf("object");
    expect(config.env.production.name).toBe(production);
    expect(config.name).not.toBe(config.env.production.name);
  });

  it(`${path}: the top level declares no routes, so a bare deploy reaches no tenant host`, () => {
    expect(config.routes ?? []).toEqual([]);
    expect(config.route).toBeUndefined();
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
  });

  it(`${path}: no top-level service binding targets a production Worker`, () => {
    for (const s of config.services ?? []) expect(PRODUCTION_WORKERS, `${s.binding} → ${s.service}`).not.toContain(s.service);
  });

  it(`${path}: production does not inherit the closed surface (workers_dev, preview_urls)`, () => {
    expect(config.env.production.workers_dev).toBe(false);
    expect(config.env.production.preview_urls).toBe(false);
  });
});

describe("the two configs agree with each other", () => {
  it("the web Worker's OBJECT_URL_MINT targets the extraction Worker of the same environment", () => {
    for (const env of ["staging", "production"]) {
      const mint = parsed.web.env[env].services.find((s) => s.binding === "OBJECT_URL_MINT");
      expect(mint?.service, env).toBe(parsed.extraction.env[env].name);
    }
    const topMint = parsed.web.services.find((s) => s.binding === "OBJECT_URL_MINT");
    expect(topMint?.service).toBe(parsed.extraction.name);
  });

  it("the web Worker's top-level WORKER_SELF_REFERENCE names the top-level Worker itself", () => {
    const self = parsed.web.services.find((s) => s.binding === "WORKER_SELF_REFERENCE");
    expect(self?.service).toBe(parsed.web.name);
  });

  it("the extraction Worker's env.production declares JOB_DB, CONFIG_DB and BUDGET_DB as binding + placeholder id, and the vars it reads", () => {
    const prod = parsed.extraction.env.production;
    expect(prod.hyperdrive).toEqual([
      { binding: "JOB_DB", id: expect.stringMatching(/^<[^<>]+>$/) },
      { binding: "CONFIG_DB", id: expect.stringMatching(/^<[^<>]+>$/) },
      { binding: "BUDGET_DB", id: expect.stringMatching(/^<[^<>]+>$/) },
    ]);
    // vars are not inherited by a named environment, so production repeats the names (values stay owner settings).
    expect(Object.keys(prod.vars ?? {}).sort()).toEqual(Object.keys(parsed.extraction.vars).sort());
  });
});

// T-211 "Deployment" rulings (#152, #170): `workers/` exposes no public route in any environment, and
// only the web app's config declares the binding that reaches its `ObjectUrlMint`.
const environments = (config) => [["top level", config], ...Object.entries(config.env ?? {})];
const mintBindings = (block) => (block.services ?? []).filter((s) => s.binding === "OBJECT_URL_MINT");

describe("the extraction Worker is reachable only over the web Worker's binding (T-211)", () => {
  it("covers the top level, staging and production of both configs (not a vacuous pass)", () => {
    for (const config of Object.values(parsed)) {
      expect(environments(config).map(([env]) => env)).toEqual(expect.arrayContaining(["top level", "staging", "production"]));
    }
  });

  it.each(environments(parsed.extraction))("workers/wrangler.jsonc %s: no route, and workers_dev is false", (_env, block) => {
    expect(block).not.toHaveProperty("routes");
    expect(block).not.toHaveProperty("route");
    expect(block.workers_dev).toBe(false);
  });

  it.each(environments(parsed.web))("wrangler.jsonc %s: declares OBJECT_URL_MINT", (_env, block) => {
    expect(mintBindings(block)).toHaveLength(1);
  });

  it.each(environments(parsed.extraction))("workers/wrangler.jsonc %s: does not declare OBJECT_URL_MINT", (_env, block) => {
    expect(mintBindings(block)).toEqual([]);
  });
});

// A command that deploys, rolls back or promotes a version must name its environment. `secret put`
// is included for command lines: without `--env` it writes to the top-level (dev) Worker.
const TARGETING = /\bwrangler\s+(deploy|rollback|versions\s+deploy|secret\s+put)\b/;

function commandLines(path) {
  const text = read(path);
  if (path.endsWith(".yml")) return text.split("\n").filter((l) => TARGETING.test(l));
  const lines = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced && TARGETING.test(line)) lines.push(line);
    // Inline code spans that spell out a full command (a hand-run line in a table, for example).
    for (const span of line.match(/`[^`]*`/g) ?? []) {
      if (/\bwrangler\s+(deploy|rollback|versions\s+deploy)\s+\S/.test(span)) lines.push(span);
    }
  }
  return lines;
}

describe("every scripted or documented wrangler deploy names its environment", () => {
  const files = [
    ...readdirSync(repo(".github/workflows")).filter((f) => f.endsWith(".yml")).map((f) => `.github/workflows/${f}`),
    ...readdirSync(repo("docs/runbooks")).filter((f) => f.endsWith(".md")).map((f) => `docs/runbooks/${f}`),
  ];

  it("finds the deploy commands it is meant to check (not a vacuous pass)", () => {
    const all = files.flatMap(commandLines);
    expect(all.some((l) => l.includes("--config workers/wrangler.jsonc"))).toBe(true);
    expect(all.some((l) => l.includes("--env production"))).toBe(true);
    expect(all.some((l) => l.includes("--env staging"))).toBe(true);
  });

  it.each(files)("%s passes --env on every wrangler deploy, rollback and secret put", (path) => {
    for (const line of commandLines(path)) expect(line, `${path}: ${line.trim()}`).toMatch(/--env[ =](staging|production)\b/);
  });
});

// #547: the three ruled sign-in limits are declared in every web Worker environment.
describe("the web Worker declares the three sign-in rate limits (#547)", () => {
  it.each(["top level", "staging", "production"])("wrangler.jsonc %s declares the sign-in limits", (env) => {
    const block = env === "top level" ? parsed.web : parsed.web.env[env];
    const limits = block.ratelimits ?? [];
    expect(limits.find((entry) => entry.name === "IDENTITY_RATE_LIMITER")?.simple).toEqual({ limit: 5, period: 60 });
    expect(limits.find((entry) => entry.name === "IDENTITY_IP_RATE_LIMITER")?.simple).toEqual({ limit: 120, period: 60 });
    expect(limits.find((entry) => entry.name === "IDENTITY_EMAIL_RATE_LIMITER")?.simple).toEqual({ limit: 30, period: 60 });
  });
});

// #909 (owner ruling): Cloudflare stores the web Worker's own log lines and not its line per request,
// which holds the request address and headers. Query strings are removed from any address it does store,
// because the sign-in callback's holds `code` and `state`. The whole object is compared, so a sampling
// rate, an export destination or traces cannot be added without changing this test.
describe("the web Worker stores its own log lines, not Cloudflare's request lines, and no query strings (#909)", () => {
  it.each(["staging", "production"])("wrangler.jsonc %s sets it in its own block, not by inheritance", (env) => {
    expect(parsed.web.env[env].observability).toEqual({ logs: { enabled: true, invocation_logs: false }, redact_query_string: true });
  });
});

describe("the extraction Worker stores every line, and Cloudflare's own line per run (#648)", () => {
  it.each(["staging", "production"])("workers/wrangler.jsonc %s sets it in its own block, not by inheritance", (env) => {
    expect(parsed.extraction.env[env].observability).toEqual({
      logs: { enabled: true, head_sampling_rate: 1, invocation_logs: true },
      redact_query_string: true,
    });
  });
});

// #467: the release preflight checks one Worker per run (the config it is given), so a workflow that
// deploys both Workers needs both runs, each before the first deploy line it covers.
const DEPLOY = /\bwrangler\s+(?:versions\s+)?deploy\b/;
const PREFLIGHT = /\bcheck-release-preflight\.mjs\b/;
const optionOf = (line, name) => new RegExp(`--${name}[ =](\\S+)`).exec(line)?.[1];
const targetOf = (line) => ({
  config: (optionOf(line, "config") ?? "wrangler.jsonc").replace(/^\.\//, ""),
  env: optionOf(line, "env"),
});

/** Deploy lines of a workflow with no earlier preflight line for the same config and env. */
function deploysWithoutPreflight(text) {
  const checked = new Set();
  const missing = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    const { config, env } = targetOf(line);
    if (PREFLIGHT.test(line)) checked.add(`${config} ${env}`);
    else if (DEPLOY.test(line) && !checked.has(`${config} ${env}`)) missing.push(line);
  }
  return missing;
}

describe("every workflow deploy is preceded by the release preflight for the same Worker and env", () => {
  const workflows = readdirSync(repo(".github/workflows")).filter((f) => f.endsWith(".yml")).map((f) => `.github/workflows/${f}`);
  const preflight = (args) => `        run: node scripts/check-release-preflight.mjs ${args}`;
  const deploy = (args) => `        run: pnpm exec wrangler deploy ${args}`;

  it("accepts a deploy of each Worker after its own preflight", () => {
    const text = [
      preflight("--env staging"),
      preflight("--env staging --config workers/wrangler.jsonc"),
      deploy("--config workers/wrangler.jsonc --env staging"),
      deploy("--env staging"),
    ].join("\n");
    expect(deploysWithoutPreflight(text)).toEqual([]);
  });

  it("reports a deploy whose preflight covers the other Worker, the other env, or comes too late", () => {
    const workers = deploy("--config workers/wrangler.jsonc --env staging").trim();
    expect(deploysWithoutPreflight([preflight("--env staging"), workers].join("\n"))).toEqual([workers]);
    expect(deploysWithoutPreflight([preflight("--env production --config workers/wrangler.jsonc"), workers].join("\n"))).toEqual([workers]);
    expect(deploysWithoutPreflight([workers, preflight("--env staging --config workers/wrangler.jsonc")].join("\n"))).toEqual([workers]);
    // A commented-out preflight is not a run.
    expect(deploysWithoutPreflight([`        # ${preflight("--env staging --config workers/wrangler.jsonc").trim()}`, workers].join("\n"))).toEqual([workers]);
  });

  it("finds deploys of both Workers in the workflows (not a vacuous pass)", () => {
    const deploys = workflows.flatMap((w) => read(w).split("\n").filter((l) => !l.trim().startsWith("#") && DEPLOY.test(l)));
    expect(deploys.map((l) => targetOf(l).config).sort()).toEqual(expect.arrayContaining(["workers/wrangler.jsonc", "wrangler.jsonc"]));
  });

  it.each(workflows)("%s runs the preflight before each deploy", (path) => {
    expect(deploysWithoutPreflight(read(path)), path).toEqual([]);
  });
});

// T-404: a refusal must stop the job. A finding exits 1, and in the staging job nothing that changes
// staging (schema push or deploy) comes before the two preflight steps, and nothing lets a failed step pass.
describe("a preflight refusal stops the staging deploy job", () => {
  const cli = repo("scripts/check-release-preflight.mjs");
  const run = (config, env) => spawnSync(process.execPath, [cli, "--env", env, "--config", config], { encoding: "utf8" });
  const withConfig = (config, check) => {
    const dir = mkdtempSync(join(tmpdir(), "toi-preflight-"));
    try {
      writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config));
      check(join(dir, "wrangler.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("exits 0 for the real staging config, and 1 when a production id is put under staging", () => {
    expect(run(repo("wrangler.jsonc"), "staging").status).toBe(0);
    const tampered = structuredClone(parsed.web);
    tampered.env.production.ratelimits[0].namespace_id = "synthetic-prod-ns";
    tampered.env.staging.ratelimits[0].namespace_id = "synthetic-prod-ns";
    withConfig(tampered, (path) => {
      const r = run(path, "staging");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("staging-reuses-production-resource-id");
    });
  });

  it("exits 1 when a staging id is put under production", () => {
    const tampered = structuredClone(parsed.web);
    tampered.env.production.ratelimits[0].namespace_id = tampered.env.staging.ratelimits[0].namespace_id;
    withConfig(tampered, (path) => {
      const r = run(path, "production");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("production-reuses-staging-resource-id");
    });
  });

  it("runs both preflights before the schema push and both deploys, and no step may fail quietly", () => {
    const lines = read(".github/workflows/deploy-staging.yml").split("\n").map((l) => l.trim()).filter((l) => !l.startsWith("#"));
    const job = lines.slice(lines.indexOf("deploy:"));
    const at = (pattern) => job.flatMap((l, i) => (pattern.test(l) ? [i] : []));
    const preflights = at(PREFLIGHT);
    const changes = at(/\bsupabase db push\b|\bwrangler\s+(?:versions\s+)?deploy\b/);
    expect(preflights).toHaveLength(2);
    expect(changes).toHaveLength(3);
    expect(Math.max(...preflights)).toBeLessThan(Math.min(...changes));
    for (const i of preflights) expect(job[i]).toMatch(/^run: node scripts\/check-release-preflight\.mjs [\w ./-]+$/);
    expect(job.filter((l) => /continue-on-error|\b(?:always|failure|cancelled)\(\)/.test(l))).toEqual([]);
  });
});
