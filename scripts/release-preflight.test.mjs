// T-404 acceptance test 1 (positive) and 4/5 (negative), written first.
//
// The rule under test is plan §17.2 step 2 as T-404 (docs/tasks/T-404-production-readiness.md) states it:
// "a `wrangler.jsonc` production environment … refuses a production project ref, production route
// pattern or production Worker name appearing in a staging environment, and the reverse … Preflight is a
// gate, not a notice: a mismatch fails the job and no deploy step runs."
//
// Every fixture here is synthetic. No real project ref, host or key appears in this file (AGENTS §4.6);
// the hosts are the `*.terraoi.app` names already public in wrangler.jsonc, and the secret-looking values
// are made-up strings that match the shapes the check looks for.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  checkHostedAuth, checkProviderSecrets, checkReleaseConfig, parseJsonc, providerSecrets, requiredBindings, requiredVars, stagingHyperdrive,
} from "./release-preflight.mjs";

/**
 * The shape of `wrangler.jsonc`: the top level is the production config and `env.<name>` overrides it.
 * Arrays replace rather than merge, which is what wrangler does, so each environment repeats the
 * bindings it wants — exactly as the real file does for `services` and `ratelimits`.
 */
/**
 * The two service bindings every environment declares on main: the web Worker's self-reference and
 * OBJECT_URL_MINT, the named-entrypoint RPC binding to the extraction Worker (#228 / ADR-0011).
 */
function services(web, extraction) {
  return [
    { binding: "WORKER_SELF_REFERENCE", service: web },
    { binding: "OBJECT_URL_MINT", service: extraction, entrypoint: "ObjectUrlMint" },
  ];
}

function config(overrides = {}) {
  const limiter = (namespaceId) => ({ name: "INQUIRY_RATE_LIMITER", namespace_id: namespaceId, simple: { limit: 3, period: 60 } });
  const signinLimits = (emailNs, ipNs, totalNs) => [
    { name: "IDENTITY_RATE_LIMITER", namespace_id: emailNs, simple: { limit: 5, period: 60 } },
    { name: "IDENTITY_IP_RATE_LIMITER", namespace_id: ipNs, simple: { limit: 120, period: 60 } },
    { name: "IDENTITY_EMAIL_RATE_LIMITER", namespace_id: totalNs, simple: { limit: 30, period: 60 } },
  ];
  return {
    name: "terraoi-web",
    workers_dev: false,
    preview_urls: false,
    vars: { TURNSTILE_SITE_KEY: "" },
    routes: [],
    assets: { directory: ".open-next/assets", binding: "ASSETS" },
    services: services("terraoi-web", "terraoi-extraction"),
    ratelimits: [limiter("1001"), ...signinLimits("1101", "1102", "1105")],
    env: {
      staging: {
        name: "terraoi-web-staging",
        services: services("terraoi-web-staging", "terraoi-extraction-staging"),
        ratelimits: [limiter("1002"), ...signinLimits("1103", "1104", "1106")],
        routes: [{ pattern: "company1-staging.example.test/*", zone_name: "example.test" }],
        vars: { TURNSTILE_SITE_KEY: "" },
        ...overrides.staging,
      },
      production: {
        name: "terraoi-web",
        services: services("terraoi-web", "terraoi-extraction"),
        ratelimits: [limiter("1003"), ...signinLimits("1107", "1108", "1109")],
        routes: [{ pattern: "company1.example.test/*", zone_name: "example.test" }],
        vars: { TURNSTILE_SITE_KEY: "" },
        ...overrides.production,
      },
      ...overrides.env,
    },
  };
}

const rules = (result) => result.findings.map((f) => f.rule);

describe("checkReleaseConfig: staging may not reference production resources", () => {
  it("passes the clean fixture", () => {
    const r = checkReleaseConfig(config(), "staging");
    expect(r.findings).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("refuses a staging block that reuses the production Worker name", () => {
    const r = checkReleaseConfig(config({ staging: { name: "terraoi-web" } }), "staging");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("staging-uses-production-worker-name");
  });

  it("takes the production Worker name from env.production when the top level is a -dev Worker (#466)", () => {
    // #466 renamed both configs' top level to a `-dev` Worker so a bare deploy cannot reach production.
    // The production name then lives only in env.production, and the staging check must still see it.
    const c = config({ staging: { name: "terraoi-web" } });
    c.name = "terraoi-web-dev";
    c.services = services("terraoi-web-dev", "terraoi-extraction-dev");
    const r = checkReleaseConfig(c, "staging");
    expect(r.findings).toContainEqual({
      rule: "staging-uses-production-worker-name",
      env: "staging",
      detail: "terraoi-web is the production Worker name",
    });
  });

  it("refuses a production route pattern under staging, including the wildcard", () => {
    const cases = [
      "terraoi.app/*",
      "*.terraoi.app/*",
      "company1.terraoi.app/*",
      "app.terraoi.app/*",
    ];
    for (const pattern of cases) {
      const r = checkReleaseConfig(
        config({ staging: { routes: [{ pattern, zone_name: "terraoi.app" }] } }),
        "staging",
      );
      expect(r.ok, pattern).toBe(false);
      expect(rules(r), pattern).toContain("staging-route-is-production");
    }
  });

  it("still accepts every staging host that carries the staging marker", () => {
    const routes = [
      { pattern: "staging.terraoi.app/*", zone_name: "terraoi.app" },
      { pattern: "company1-staging.terraoi.app/*", zone_name: "terraoi.app" },
      { pattern: "company2-staging.terraoi.app/*", zone_name: "terraoi.app" },
    ];
    expect(checkReleaseConfig(config({ staging: { routes } }), "staging").ok).toBe(true);
  });

  it("refuses a staging service binding that points at the production Worker", () => {
    // Inherited top-level `services` are the easy mistake here: the block above overrides them for a
    // reason, and forgetting to is how a staging Worker ends up calling production in production's
    // own name.
    const r = checkReleaseConfig(
      config({ staging: { services: [{ binding: "WORKER_SELF_REFERENCE", service: "terraoi-web" }] } }),
      "staging",
    );
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("staging-service-points-at-production-worker");
  });

  it("refuses a Supabase project reference anywhere in the target environment", () => {
    // Synthetic: this ref string is not a real project.
    const r = checkReleaseConfig(
      config({ staging: { vars: { API_URL: "https://abcdefghijklmnopqrst.supabase.co/rest/v1" } } }),
      "staging",
    );
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("project-ref-in-config");
  });
});

describe("checkReleaseConfig: production may not reference staging resources (the mirror)", () => {
  it("refuses a Supabase project reference in the production environment as well", () => {
    // The check cannot tell whose project a ref names, so it refuses any ref, in either environment.
    const vars = { TURNSTILE_SITE_KEY: "", API_URL: "https://abcdefghijklmnopqrst.supabase.co/rest/v1" };
    const r = checkReleaseConfig(config({ production: { vars } }), "production");
    expect(r.ok).toBe(false);
    expect(r.findings).toContainEqual({ rule: "project-ref-in-config", env: "production", detail: "API_URL names a Supabase project URL" });
  });

  it("refuses a staging route pattern in the production environment", () => {
    const r = checkReleaseConfig(
      config({ production: { routes: [{ pattern: "company1-staging.example.test/*", zone_name: "example.test" }] } }),
      "production",
    );
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("production-route-is-staging");
  });

  it("refuses a production block whose Worker name carries the staging suffix", () => {
    const r = checkReleaseConfig(config({ production: { name: "terraoi-web-staging" } }), "production");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("production-uses-staging-worker-name");
  });
});

describe("checkReleaseConfig: bindings and secret material", () => {
  it("refuses an environment missing a binding the code reads", () => {
    const r = checkReleaseConfig(config(), "production");
    expect(r.ok).toBe(false);
    const missing = r.findings.filter((f) => f.rule === "missing-binding");
    expect(missing.map((f) => f.detail)).toEqual(expect.arrayContaining(["SESSION_DB", "CONFIG_DB", "JOB_DB", "INQUIRY_DB", "BUDGET_DB"]));
  });

  it("passes production once every required binding is declared with a filled id", () => {
    const production = {
      name: "terraoi-web",
      routes: [{ pattern: "company1.example.test/*", zone_name: "example.test" }],
      vars: { TURNSTILE_SITE_KEY: "" },
      // wrangler 4.157 Hyperdrive: binding + id only (no database_id / database URL fields).
      hyperdrive: [
        { binding: "SESSION_DB", id: "hd-prod-session" },
        { binding: "CONFIG_DB", id: "hd-prod-config" },
        { binding: "JOB_DB", id: "hd-prod-job" },
        { binding: "INQUIRY_DB", id: "hd-prod-inquiry" },
        { binding: "BUDGET_DB", id: "hd-prod-budget" },
      ],
      services: services("terraoi-web", "terraoi-extraction"),
      ratelimits: [
        { name: "INQUIRY_RATE_LIMITER", namespace_id: "1003", simple: { limit: 3, period: 60 } },
        { name: "IDENTITY_RATE_LIMITER", namespace_id: "1107", simple: { limit: 5, period: 60 } },
        { name: "IDENTITY_IP_RATE_LIMITER", namespace_id: "1108", simple: { limit: 120, period: 60 } },
        { name: "IDENTITY_EMAIL_RATE_LIMITER", namespace_id: "1109", simple: { limit: 30, period: 60 } },
      ],
      assets: { directory: ".open-next/assets", binding: "ASSETS" },
    };
    const r = checkReleaseConfig(config({ production }), "production");
    expect(r.findings).toEqual([]);
  });

  it("refuses a var that holds what looks like a connection string or a token value", () => {
    // The Postgres schemes are assembled rather than written out, and these URIs carry no
    // user:password. Not decoration: the `secrets` CI job runs TruffleHog over the PR's
    // commits with --results=verified,unknown, so it fails on *unverified* matches, and its
    // Postgres detector keys on the same scheme the rule under test keys on. A written-out
    // fixture carrying that scheme, a credential and a host is indistinguishable from a real
    // leak to that job, and the first version of this test did exactly that and made the job
    // red - which is why this comment never spells the scheme and `://` side by side either: a
    // scanner reading this file cannot tell a warning about a pattern from the pattern.
    // The value the rule
    // sees at runtime is unchanged, and a credential-free URI is the stronger fixture: a
    // regex that demanded a user:password would fail here rather than pass.
    // Before inlining this back: run `pnpm exec vitest run scripts/`, then expect the
    // `secrets` job to go red again.
    const pgScheme = "post" + "gres";
    const suspects = [
      `${pgScheme}://db.example.test:5432/postgres`,
      `${pgScheme}ql://db.example.test:5432/postgres`,
      "eyJhbGciOiJIUzI1NiJ9.e30.e30",
      "-----BEGIN PRIVATE KEY-----",
      "aws_secret_access_key = abcdef0123456789",
    ];
    for (const value of suspects) {
      const r = checkReleaseConfig(config({ production: { vars: { MAYBE: value } } }), "production");
      expect(r.ok, value).toBe(false);
      expect(rules(r), value).toContain("secret-shaped-var");
    }
  });

  it("accepts an empty placeholder var, because the binding name is not the secret", () => {
    const r = checkReleaseConfig(config({ production: { vars: { TURNSTILE_SITE_KEY: "" } } }), "production");
    expect(rules(r)).not.toContain("secret-shaped-var");
  });

  it("names the bindings each environment must declare", () => {
    // Production checklist includes CONFIG_DB/JOB_DB (owner T-004 / T-116 / T-211) plus the
    // SESSION_DB/INQUIRY_DB names code on main already reads.
    expect(requiredBindings("production")).toEqual(expect.arrayContaining(["SESSION_DB", "CONFIG_DB", "JOB_DB", "INQUIRY_DB"]));
    // #465 / #134: the budget ledger's own role is reached only over BUDGET_DB, and the meter is null without it.
    expect(requiredBindings("production")).toContain("BUDGET_DB");
    expect(requiredBindings("staging")).not.toContain("BUDGET_DB");
    // Staging Hyperdrive is still an owner step; requiring it here would fail every staging deploy.
    expect(requiredBindings("staging")).toEqual(expect.arrayContaining(["ASSETS", "WORKER_SELF_REFERENCE"]));
    // Round 3 B4: the extraction-Worker RPC binding is read by the app on main (#228), in both.
    expect(requiredBindings("staging")).toContain("OBJECT_URL_MINT");
    expect(requiredBindings("production")).toContain("OBJECT_URL_MINT");
    // #547: all three sign-in limits are required in staging and production.
    for (const name of ["IDENTITY_RATE_LIMITER", "IDENTITY_IP_RATE_LIMITER", "IDENTITY_EMAIL_RATE_LIMITER"]) {
      expect(requiredBindings("staging"), name).toContain(name);
      expect(requiredBindings("production"), name).toContain(name);
    }
  });

  it.each(["IDENTITY_RATE_LIMITER", "IDENTITY_IP_RATE_LIMITER", "IDENTITY_EMAIL_RATE_LIMITER"])("refuses staging and production without %s (#547)", (name) => {
    const drop = (block) => {
      block.ratelimits = (block.ratelimits ?? []).filter((entry) => entry.name !== name);
    };
    const staging = config();
    drop(staging.env.staging);
    expect(checkReleaseConfig(staging, "staging").findings).toContainEqual({ rule: "missing-binding", env: "staging", detail: name });
    const production = config();
    drop(production.env.production);
    expect(checkReleaseConfig(production, "production").findings).toContainEqual({ rule: "missing-binding", env: "production", detail: name });
  });

  it("refuses a Postgres URI hidden in hyperdrive.localConnectionString", () => {
    const pgScheme = "post" + "gres";
    const r = checkReleaseConfig(
      config({
        staging: {
          hyperdrive: [{ binding: "SESSION_DB", id: "hd-staging-only", localConnectionString: `${pgScheme}://db.example.test:5432/postgres` }],
        },
      }),
      "staging",
    );
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("secret-shaped-var");
  });
});

describe("checkReleaseConfig: resource ids stay isolated across environments (§17.2 step 2)", () => {
  it("refuses staging that reuses a production Hyperdrive id", () => {
    const r = checkReleaseConfig(
      config({
        production: {
          hyperdrive: [{ binding: "SESSION_DB", id: "hd-prod-shared" }],
          routes: [{ pattern: "company1.example.test/*", zone_name: "example.test" }],
        },
        staging: {
          hyperdrive: [{ binding: "SESSION_DB", id: "hd-prod-shared" }],
        },
      }),
      "staging",
    );
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("staging-reuses-production-resource-id");
  });

  it("refuses staging that copies the top-level ratelimit namespace id", () => {
    const r = checkReleaseConfig(
      config({
        staging: {
          ratelimits: [
            { name: "INQUIRY_RATE_LIMITER", namespace_id: "1001", simple: { limit: 3, period: 60 } },
            { name: "IDENTITY_RATE_LIMITER", namespace_id: "1103", simple: { limit: 5, period: 60 } },
            { name: "IDENTITY_IP_RATE_LIMITER", namespace_id: "1104", simple: { limit: 120, period: 60 } },
            { name: "IDENTITY_EMAIL_RATE_LIMITER", namespace_id: "1106", simple: { limit: 30, period: 60 } },
          ],
        },
      }),
      "staging",
    );
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("staging-reuses-production-resource-id");
  });

  it("refuses staging that omits ratelimits and would inherit the top-level namespace", () => {
    const base = config();
    delete base.env.staging.ratelimits;
    const r = checkReleaseConfig(base, "staging");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("staging-inherits-toplevel-resource-id");
  });

  it("exempts angle-bracket placeholders from the resource-id comparison", () => {
    const r = checkReleaseConfig(
      config({
        production: {
          hyperdrive: [
            { binding: "SESSION_DB", id: "<PROD_SESSION_DB_HYPERDRIVE_ID>" },
            { binding: "CONFIG_DB", id: "<PROD_CONFIG_DB_HYPERDRIVE_ID>" },
            { binding: "JOB_DB", id: "<PROD_JOB_DB_HYPERDRIVE_ID>" },
            { binding: "INQUIRY_DB", id: "<PROD_INQUIRY_DB_HYPERDRIVE_ID>" },
          ],
          routes: [{ pattern: "company1.example.test/*", zone_name: "example.test" }],
          services: services("terraoi-web", "terraoi-extraction"),
          ratelimits: [
            { name: "INQUIRY_RATE_LIMITER", namespace_id: "<PROD_RATE_LIMIT_NS>", simple: { limit: 3, period: 60 } },
            { name: "IDENTITY_RATE_LIMITER", namespace_id: "<PROD_IDENTITY_RATE_LIMIT_NS>", simple: { limit: 5, period: 60 } },
            { name: "IDENTITY_IP_RATE_LIMITER", namespace_id: "<PROD_IDENTITY_IP_RATE_LIMIT_NS>", simple: { limit: 120, period: 60 } },
            { name: "IDENTITY_EMAIL_RATE_LIMITER", namespace_id: "<PROD_IDENTITY_EMAIL_RATE_LIMIT_NS>", simple: { limit: 30, period: 60 } },
          ],
          assets: { directory: ".open-next/assets", binding: "ASSETS" },
        },
        staging: {
          hyperdrive: [{ binding: "SESSION_DB", id: "<PROD_SESSION_DB_HYPERDRIVE_ID>" }],
        },
      }),
      "staging",
    );
    expect(rules(r)).not.toContain("staging-reuses-production-resource-id");
  });
});

describe("a leftover placeholder in the environment being deployed (#465 item 3)", () => {
  const placeholders = (result) => result.findings.filter((f) => f.rule === "placeholder-in-target").map((f) => f.detail);

  it("refuses an unfilled id in a resource array, a var and a route", () => {
    const production = {
      hyperdrive: [{ binding: "SESSION_DB", id: "<PROD_SESSION_DB_HYPERDRIVE_ID>" }],
      vars: { TURNSTILE_SITE_KEY: "<PROD_TURNSTILE_SITE_KEY>" },
      routes: [{ pattern: "<PROD_HOST>/*", zone_name: "example.test" }],
    };
    const r = checkReleaseConfig(config({ production }), "production");
    expect(r.ok).toBe(false);
    expect(placeholders(r).sort()).toEqual([
      "TURNSTILE_SITE_KEY is still <PROD_TURNSTILE_SITE_KEY>",
      "id is still <PROD_SESSION_DB_HYPERDRIVE_ID>",
      "pattern is still <PROD_HOST>",
    ]);
  });

  it("refuses one under staging as well, when staging is the target", () => {
    const r = checkReleaseConfig(config({ staging: { hyperdrive: [{ binding: "SESSION_DB", id: "<STAGING_ID>" }] } }), "staging");
    expect(placeholders(r)).toEqual(["id is still <STAGING_ID>"]);
  });

  it("does not block a staging deploy on production's unfilled ids", () => {
    const r = checkReleaseConfig(config({ production: { hyperdrive: [{ binding: "SESSION_DB", id: "<PROD_ID>" }] } }), "staging");
    expect(r.findings).toEqual([]);
  });

  it("does not mistake an address in angle brackets for a placeholder", () => {
    const r = checkReleaseConfig(config({ staging: { vars: { TURNSTILE_SITE_KEY: "", FROM: "TerraOI <noreply@example.test>" } } }), "staging");
    expect(placeholders(r)).toEqual([]);
  });
});

describe("OBJECT_URL_MINT and the extraction Worker (Round 3 B4)", () => {
  // Wrangler replaces arrays rather than merging them, so a `services` array in env.production that
  // forgets OBJECT_URL_MINT ships a production Worker with no binding at all, and the mint (the only
  // path to object bytes, ADR-0011) fails on every call.
  const withProductionServices = (list) => checkReleaseConfig(config({ production: { services: list } }), "production");

  it("refuses a production block whose services omit OBJECT_URL_MINT", () => {
    const r = withProductionServices([{ binding: "WORKER_SELF_REFERENCE", service: "terraoi-web" }]);
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual(expect.arrayContaining([{ rule: "missing-binding", env: "production", detail: "OBJECT_URL_MINT" }]));
  });

  it("refuses a production OBJECT_URL_MINT whose target ends in -staging", () => {
    const r = withProductionServices(services("terraoi-web", "terraoi-extraction-staging"));
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual(
      expect.arrayContaining([
        { rule: "production-service-points-at-staging-worker", env: "production", detail: "OBJECT_URL_MINT → terraoi-extraction-staging" },
      ]),
    );
  });

  it("refuses a staging OBJECT_URL_MINT aimed at the production extraction Worker", () => {
    // The old rule compared service targets with the web Worker's name only, so a staging binding to
    // `terraoi-extraction` (production's extraction Worker) passed. Any non-staging target is refused.
    const r = checkReleaseConfig(config({ staging: { services: services("terraoi-web-staging", "terraoi-extraction") } }), "staging");
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual(
      expect.arrayContaining([
        { rule: "staging-service-points-at-production-worker", env: "staging", detail: "OBJECT_URL_MINT → terraoi-extraction" },
      ]),
    );
  });

  it("refuses a production OBJECT_URL_MINT that names a different entrypoint than staging", () => {
    const list = services("terraoi-web", "terraoi-extraction");
    list[1] = { ...list[1], entrypoint: "default" };
    const r = withProductionServices(list);
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("service-entrypoint-differs");
  });
});

describe("production carries a counterpart for every binding staging declares", () => {
  // main keeps adding bindings to env.staging (OBJECT_URL_MINT arrived after this branch was written),
  // and a production block written earlier silently lacks them. The parity rule catches the next one.
  it("refuses a staging-only service binding", () => {
    const r = checkReleaseConfig(
      config({
        staging: {
          services: [...services("terraoi-web-staging", "terraoi-extraction-staging"), { binding: "NEW_RPC", service: "terraoi-new-staging" }],
        },
      }),
      "production",
    );
    expect(r.findings).toEqual(expect.arrayContaining([{ rule: "production-lacks-staging-binding", env: "production", detail: "NEW_RPC" }]));
  });

  it("refuses staging-only kv, d1, r2, queue, durable-object and hyperdrive bindings", () => {
    const r = checkReleaseConfig(
      config({
        staging: {
          kv_namespaces: [{ binding: "CACHE_KV", id: "kv-staging" }],
          d1_databases: [{ binding: "META_D1", database_id: "d1-staging" }],
          r2_buckets: [{ binding: "BLOBS", bucket_name: "blobs-staging" }],
          queues: { producers: [{ binding: "JOBS_Q", queue: "jobs-staging" }] },
          durable_objects: { bindings: [{ name: "ROOMS", class_name: "Room" }] },
          hyperdrive: [{ binding: "BUDGET_DB", id: "hd-staging" }],
        },
      }),
      "production",
    );
    const lacking = r.findings.filter((f) => f.rule === "production-lacks-staging-binding").map((f) => f.detail);
    expect(lacking.sort()).toEqual(["BLOBS", "BUDGET_DB", "CACHE_KV", "JOBS_Q", "META_D1", "ROOMS"]);
  });

  it("refuses a var name staging declares and production does not", () => {
    const r = checkReleaseConfig(config({ staging: { vars: { TURNSTILE_SITE_KEY: "", SITE_URL: "" } } }), "production");
    expect(r.findings).toEqual(expect.arrayContaining([{ rule: "production-lacks-staging-var", env: "production", detail: "SITE_URL" }]));
  });

  it("does not inherit top-level vars into a named environment (wrangler treats vars as non-inheritable)", () => {
    const base = config();
    delete base.env.production.vars;
    base.vars = { TURNSTILE_SITE_KEY: "" };
    base.env.staging.vars = { TURNSTILE_SITE_KEY: "" };
    const r = checkReleaseConfig(base, "production");
    expect(r.findings).toEqual(expect.arrayContaining([{ rule: "production-lacks-staging-var", env: "production", detail: "TURNSTILE_SITE_KEY" }]));
  });

  it("still scans top-level strings for secret shapes once vars stop being inherited", () => {
    const base = config();
    base.vars = { LEAK: "eyJhbGciOiJIUzI1NiJ9.e30.e30" };
    expect(rules(checkReleaseConfig(base, "staging"))).toContain("secret-shaped-var");
  });
});

describe("checkReleaseConfig: it refuses to check nothing", () => {
  it("fails rather than passing when the named environment does not exist", () => {
    const r = checkReleaseConfig(config(), "prod");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("unknown-environment");
    expect(r.findings[0].detail).toMatch(/prod/);
  });

  it("fails when the target environment declares no routes at all", () => {
    // A Worker with no routes answers on workers.dev only, which §4.1 forbids as a tenant entry
    // point; a deploy that silently has no routes is the zero-step-passes failure §100 describes.
    const r = checkReleaseConfig(config({ staging: { routes: [] } }), "staging");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("no-routes-declared");
  });
});

describe("a config with no env.production block at all", () => {
  it("says so, instead of quietly checking the top level as if it were complete", () => {
    const partial = config();
    delete partial.env.production;
    const r = checkReleaseConfig(partial, "production");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("production-has-no-env-block");
  });
});

describe("parseJsonc", () => {
  it("strips trailing commas outside strings but keeps commas that belong to string values", () => {
    const parsed = parseJsonc(`{
      "keep": "hello, world",
      "arr": [1, 2,],
      "obj": { "a": 1, },
    }`);
    expect(parsed.keep).toBe("hello, world");
    expect(parsed.arr).toEqual([1, 2]);
    expect(parsed.obj).toEqual({ a: 1 });
  });
});

describe("the real wrangler.jsonc", () => {
  const path = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
  const real = parseJsonc(readFileSync(path, "utf8"));

  it("parses as JSONC, comments and all", () => {
    expect(real.env.staging.name).toBe("terraoi-web-staging");
    expect(real.env.staging.routes.length).toBeGreaterThan(0);
  });

  it("declares production Hyperdrive as binding + id only", () => {
    for (const entry of real.env.production.hyperdrive) {
      expect(entry).toEqual(expect.objectContaining({ binding: expect.any(String), id: expect.stringMatching(/^</) }));
      expect(entry).not.toHaveProperty("database_id");
      expect(entry).not.toHaveProperty("database");
    }
  });

  it("declares an explicit production environment, so a staging value can no longer be inherited", () => {
    expect(real.env.production).toBeTypeOf("object");
    expect(real.env.production.name).toBe("terraoi-web");
  });

  it("passes the preflight for staging", () => {
    expect(checkReleaseConfig(real, "staging").findings).toEqual([]);
  });

  it("leaves production with only the owner's lines to fill: the routes and each placeholder id", () => {
    // The block declares the bindings by name; the routes stay empty until the owner verifies DNS, and
    // each id is a placeholder until the owner creates the resource (T-004). So the honest expectation
    // is not "production passes" but "nothing is missing except what an agent must not do", and every
    // one of those lines is reported, so a half-filled block cannot be deployed (#465).
    const r = checkReleaseConfig(real, "production");
    expect(r.findings.map((f) => `${f.rule}: ${f.detail}`).sort()).toEqual([
      "no-routes-declared: production declares 0 routes, so nothing new would be reachable",
      "placeholder-in-target: id is still <PROD_BUDGET_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: id is still <PROD_CONFIG_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: id is still <PROD_INQUIRY_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: id is still <PROD_JOB_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: id is still <PROD_SESSION_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: namespace_id is still <PROD_IDENTITY_EMAIL_RATE_LIMIT_NS>",
      "placeholder-in-target: namespace_id is still <PROD_IDENTITY_IP_RATE_LIMIT_NS>",
      "placeholder-in-target: namespace_id is still <PROD_IDENTITY_RATE_LIMIT_NS>",
      "placeholder-in-target: namespace_id is still <PROD_INQUIRY_RATE_LIMIT_NS>",
    ]);
  });

  it("refuses a staging route copied into env.production", () => {
    const tampered = structuredClone(real);
    tampered.env.production.routes = [{ pattern: "company1-staging.terraoi.app/*", zone_name: "terraoi.app" }];
    const r = checkReleaseConfig(tampered, "production");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("production-route-is-staging");
  });

  it("refuses a secret-shaped value in env.production, where the placeholders live", () => {
    const tampered = structuredClone(real);
    tampered.env.production.vars.SESSION_TOKEN_KEY = "eyJhbGciOiJIUzI1NiJ9.e30.e30";
    const r = checkReleaseConfig(tampered, "production");
    expect(rules(r)).toContain("secret-shaped-var");
  });

  it("binds OBJECT_URL_MINT in env.production to the production extraction Worker's named entrypoint", () => {
    expect(real.env.production.services).toEqual(
      expect.arrayContaining([{ binding: "OBJECT_URL_MINT", service: "terraoi-extraction", entrypoint: "ObjectUrlMint" }]),
    );
  });

  // T-004 step 4: the owner binds all five in one pull request. These run on the real file with synthetic
  // ids, so that pull request is known to pass before anyone creates a resource.
  describe("with the owner's staging Hyperdrive bindings", () => {
    const names = ["SESSION_DB", "JOB_DB", "CONFIG_DB", "BUDGET_DB", "INQUIRY_DB"];
    const bound = (keep) => {
      const c = structuredClone(real);
      c.env.staging.hyperdrive = keep.map((binding) => ({ binding, id: `hd-synthetic-${binding.toLowerCase()}` }));
      return c;
    };

    it("passes with none of them, and with all of them", () => {
      expect([...stagingHyperdrive()].sort()).toEqual([...names].sort());
      expect(checkReleaseConfig(bound([]), "staging").findings).toEqual([]);
      expect(checkReleaseConfig(bound(names), "staging").findings).toEqual([]);
    });

    it.each(names)("refuses staging when only %s is left out", (missing) => {
      const r = checkReleaseConfig(bound(names.filter((n) => n !== missing)), "staging");
      expect(r.findings).toEqual([{ rule: "missing-binding", env: "staging", detail: missing }]);
    });

    it("requires each of them in production, whatever staging declares", () => {
      expect(requiredBindings("production")).toEqual(expect.arrayContaining(names));
    });
  });

  it("keeps REQUIRED in step with every binding the real env.staging declares", () => {
    const staging = real.env.staging;
    const declared = [
      real.assets?.binding,
      ...(staging.services ?? []).map((s) => s.binding),
      ...(staging.ratelimits ?? []).map((r) => r.name),
      ...(staging.hyperdrive ?? []).map((h) => h.binding),
    ].filter(Boolean);
    for (const name of declared) {
      expect([...requiredBindings("staging"), ...stagingHyperdrive()], name).toContain(name);
      expect(requiredBindings("production"), name).toContain(name);
    }
  });

  it("refuses the real file if env.production drops OBJECT_URL_MINT", () => {
    const tampered = structuredClone(real);
    tampered.env.production.services = tampered.env.production.services.filter((s) => s.binding !== "OBJECT_URL_MINT");
    const found = rules(checkReleaseConfig(tampered, "production"));
    expect(found).toContain("missing-binding");
    expect(found).toContain("production-lacks-staging-binding");
  });

  it("refuses a staging Worker name in env.production", () => {
    const tampered = structuredClone(real);
    tampered.env.production.name = "terraoi-web-staging";
    expect(rules(checkReleaseConfig(tampered, "production"))).toContain("production-uses-staging-worker-name");
  });
});

describe("the extraction Worker (workers/wrangler.jsonc)", () => {
  const workersDir = fileURLToPath(new URL("../workers/", import.meta.url));
  const real = parseJsonc(readFileSync(`${workersDir}wrangler.jsonc`, "utf8"));
  const lines = (result) => result.findings.map((f) => `${f.rule}: ${f.detail}`);

  /**
   * The real config with the owner's production placeholders filled in, then `edit` applied. Staging's
   * own Hyperdrive is left out: the owner adds it later (T-004), and these cases must not change then.
   */
  function filled(edit = () => {}) {
    const c = structuredClone(real);
    delete c.env.staging.hyperdrive;
    c.env.production.hyperdrive = [
      { binding: "JOB_DB", id: "hd-prod-job" },
      { binding: "CONFIG_DB", id: "hd-prod-config" },
      { binding: "BUDGET_DB", id: "hd-prod-budget" },
    ];
    c.env.production.vars.TOI_WORKERS_AI_ACCOUNT_ID = "synthetic-account";
    edit(c.env.production, c.env.staging, c);
    return c;
  }

  it("is checked against its own list: staging passes, production owes only the owner's values", () => {
    expect(checkReleaseConfig(real, "staging").findings).toEqual([]);
    expect(lines(checkReleaseConfig(real, "production"))).toEqual([
      "placeholder-in-target: TOI_WORKERS_AI_ACCOUNT_ID is still <PROD_WORKERS_AI_ACCOUNT_ID>",
      "placeholder-in-target: id is still <PROD_JOB_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: id is still <PROD_CONFIG_DB_HYPERDRIVE_ID>",
      "placeholder-in-target: id is still <PROD_BUDGET_DB_HYPERDRIVE_ID>",
    ]);
  });

  it("passes staging once the owner binds its JOB_DB", () => {
    const c = structuredClone(real);
    c.env.staging.hyperdrive = [{ binding: "JOB_DB", id: "hd-synthetic-job" }];
    expect(checkReleaseConfig(c, "staging").findings).toEqual([]);
  });

  it("passes production once those are filled", () => {
    expect(checkReleaseConfig(filled(), "production").findings).toEqual([]);
  });

  it("does not declare TOI_SUPABASE_URL as a var: it is a Worker secret (#656)", () => {
    for (const block of [real, real.env.staging, real.env.production]) {
      expect(Object.keys(block.vars ?? {})).not.toContain("TOI_SUPABASE_URL");
    }
    expect(requiredVars("staging", "terraoi-extraction")).not.toContain("TOI_SUPABASE_URL");
    expect(requiredVars("production", "terraoi-extraction")).not.toContain("TOI_SUPABASE_URL");
    const declared = filled((p, s) => {
      p.vars.TOI_SUPABASE_URL = "";
      s.vars.TOI_SUPABASE_URL = "";
    });
    expect(lines(checkReleaseConfig(declared, "staging"))).toContain("secret-declared-as-var: TOI_SUPABASE_URL");
    expect(lines(checkReleaseConfig(declared, "production"))).toContain("secret-declared-as-var: TOI_SUPABASE_URL");
  });

  it("requires exactly the names its code reads; the four secrets are the owner's `wrangler secret put`", () => {
    const secrets = ["TOI_SUPABASE_URL", "TOI_STORAGE_SERVICE_ROLE_KEY", "TOI_WORKER_TOKEN", "TOI_WORKERS_AI_TOKEN"];
    const read = new Set();
    // The index stage hands its `env` to the gateway's embedder, which reads the embedding names (#552).
    for (const file of [...readdirSync(workersDir), "../src/platform/gateway/embed.ts"]) {
      // job-adapters.ts is imported by the app Worker's /api/jobs routes only, never by this Worker.
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file === "job-adapters.ts") continue;
      for (const m of readFileSync(workersDir + file, "utf8").matchAll(/\benv\??\.([A-Z][A-Z0-9_]*)/g)) read.add(m[1]);
    }
    const required = [...requiredBindings("production", "terraoi-extraction"), ...requiredVars("production", "terraoi-extraction")];
    expect([...read].sort()).toEqual([...required, ...secrets].sort());
  });

  it("refuses production without JOB_DB or without a var it reads", () => {
    const without = (name) => filled((p) => { p.hyperdrive = p.hyperdrive.filter((h) => h.binding !== name); });
    expect(lines(checkReleaseConfig(without("JOB_DB"), "production"))).toEqual(["missing-binding: JOB_DB"]);
    expect(lines(checkReleaseConfig(without("CONFIG_DB"), "production"))).toEqual(["missing-binding: CONFIG_DB"]);
    expect(lines(checkReleaseConfig(without("BUDGET_DB"), "production"))).toEqual(["missing-binding: BUDGET_DB"]);
    expect(lines(checkReleaseConfig(filled((p) => delete p.vars.TOI_WORKERS_AI_ACCOUNT_ID), "production"))).toEqual([
      "missing-var: TOI_WORKERS_AI_ACCOUNT_ID",
    ]);
    expect(lines(checkReleaseConfig(filled((p, s) => { delete p.vars.TOI_STORAGE_BUCKET; delete s.vars.TOI_STORAGE_BUCKET; }), "production"))).toEqual([
      "missing-var: TOI_STORAGE_BUCKET",
    ]);
  });

  it.each([
    ["its Worker name", (p) => { p.name = "terraoi-extraction-staging"; }, "production-uses-staging-worker-name"],
    ["its Hyperdrive id", (p, s) => { s.hyperdrive = [{ binding: "JOB_DB", id: "hd-prod-job" }]; }, "production-reuses-staging-resource-id"],
    ["a staging-named bucket", (p) => { p.vars.TOI_STORAGE_BUCKET = "knowledge-staging"; }, "staging-value-in-production"],
  ])("refuses a staging value in its production block: %s", (_what, edit, rule) => {
    const r = checkReleaseConfig(filled(edit), "production");
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain(rule);
  });

  it("accepts the same bucket name in both environments: each project has its own `knowledge` bucket", () => {
    expect(real.env.staging.vars.TOI_STORAGE_BUCKET).toBe(real.env.production.vars.TOI_STORAGE_BUCKET);
    expect(rules(checkReleaseConfig(filled(), "production"))).not.toContain("production-reuses-staging-var");
  });

  it("refuses a route: ADR-0011 gives this Worker no public surface", () => {
    for (const env of ["staging", "production"]) {
      const host = env === "staging" ? "jobs-staging.example.test" : "jobs.example.test";
      const c = filled((p, s) => { (env === "staging" ? s : p).routes = [{ pattern: `${host}/*`, zone_name: "example.test" }]; });
      expect(lines(checkReleaseConfig(c, env)), env).toEqual([`route-on-closed-worker: ${host}/*`]);
    }
  });

  it("does not give the web Worker the shorter list when only one name says extraction", () => {
    const c = config({ staging: { name: "terraoi-extraction-staging" } });
    expect(lines(checkReleaseConfig(c, "production"))).toContain("missing-binding: SESSION_DB");
  });
});

describe("checkProviderSecrets: each expected provider secret that is missing (#297 D-7)", () => {
  const deployed = (...names) => JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));
  const web = providerSecrets("terraoi-web");

  it.each(["terraoi-web", "terraoi-extraction"])("%s: reports exactly the absent names", (worker) => {
    const expected = providerSecrets(worker);
    expect(expected.length).toBeGreaterThan(0);
    expect(checkProviderSecrets(deployed(...expected), worker)).toEqual({ checked: true, missing: [] });
    expect(checkProviderSecrets("[]", worker)).toEqual({ checked: true, missing: expected });
    for (const name of expected) {
      const others = expected.filter((n) => n !== name);
      expect(checkProviderSecrets(deployed(...others, "SESSION_TOKEN_KEY"), worker)).toEqual({ checked: true, missing: [name] });
    }
  });

  it("matches whole names only", () => {
    const near = web.flatMap((n) => [`${n}_OLD`, n.toLowerCase()]);
    expect(checkProviderSecrets(deployed(...near), "terraoi-web").missing).toEqual(web);
  });

  it.each([
    ["nothing", undefined],
    ["empty text", " \n"],
    ["text that is not JSON", "sentinel-value"],
    ["null", "null"],
    ["an object", '{"TOI_CLAUDE_API_KEY":"sentinel-value"}'],
    ["a list of strings", '["TOI_CLAUDE_API_KEY"]'],
    ["an entry with no name", '[{"name":"TOI_CLAUDE_API_KEY"},{"type":"secret_text"}]'],
    ["an entry with an empty name", '[{"name":""}]'],
    ["a null entry", "[null]"],
  ])("does not call %s a check, and quotes none of it", (_what, text) => {
    const r = checkProviderSecrets(text, "terraoi-web");
    expect(r.checked).toBe(false);
    expect(r).not.toHaveProperty("missing");
    expect(r.reason).toBeTruthy();
    expect(JSON.stringify(r)).not.toContain("sentinel-value");
  });

  it("does not pass a Worker it has no list for", () => {
    expect(checkProviderSecrets("[]", "some-other-worker").checked).toBe(false);
  });

  // One source for the names: the gateway's own env types. Secret or plain var comes from the runbook's
  // inventory, which env-inventory.test.mjs already keeps complete.
  const repoFile = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");
  const inventory = repoFile("docs/runbooks/staging-bring-up.md");
  const kindOf = (name) => inventory.split("\n").find((l) => l.startsWith(`| \`${name}\` |`))?.split("|")[3].trim() ?? "no row";
  function providerNames(path, interfaceName) {
    const file = ts.createSourceFile(path, repoFile(path), ts.ScriptTarget.Latest, true);
    const type = file.statements.find((s) => ts.isInterfaceDeclaration(s) && s.name.text === interfaceName);
    // CONFIG_DB and the like are bindings, which checkReleaseConfig covers.
    return type.members.map((m) => m.name.text).filter((n) => !n.endsWith("_DB"));
  }

  it.each([
    ["terraoi-web", "src/platform/gateway/production-bundle.ts", "GatewayBundleEnv", ["TOI_LOCAL_BOX_BASE_URL", "TOI_WORKERS_AI_ACCOUNT_ID"]],
    ["terraoi-extraction", "src/platform/gateway/embed.ts", "EmbeddingEnv", ["TOI_WORKERS_AI_ACCOUNT_ID"]],
  ])("%s: expects exactly the secrets %s declares, and not its plain vars", (worker, path, type, vars) => {
    const names = providerNames(path, type);
    const plain = names.filter((n) => /^Var\b/.test(kindOf(n)));
    expect(plain.sort()).toEqual(vars);
    const secrets = names.filter((n) => !plain.includes(n));
    for (const name of secrets) expect(kindOf(name), name).toMatch(/^Secret\b/);
    expect(providerSecrets(worker).toSorted()).toEqual(secrets.sort());
  });
});

// #624: an invitation is claimed on `auth.users.email_confirmed_at` alone, which proves who owns the
// address only while the hosted project requires email confirmation. Every fetch here is a stub.
describe("checkHostedAuth: the hosted project must not auto-confirm email (#624)", () => {
  const REF = "abcdefghijklmnopqrst";
  const url = `https://${REF}.supabase.co`;
  const key = "synthetic-publishable-key";
  const reply = (body, status = 200) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  const check = (fetchImpl, over = {}) => checkHostedAuth({ url, key, fetchImpl, ...over });
  const jwt = (role) => ["x", Buffer.from(JSON.stringify({ role })).toString("base64url"), "x"].join(".");

  it("passes only when the project says it does not auto-confirm", async () => {
    expect(await check(reply({ mailer_autoconfirm: false, phone_autoconfirm: true }))).toEqual({ checked: true, autoConfirms: false });
  });

  it("reports a project that auto-confirms email", async () => {
    expect(await check(reply({ mailer_autoconfirm: true }))).toEqual({ checked: true, autoConfirms: true });
  });

  it.each([
    ["no such field", { phone_autoconfirm: false }],
    ["the text false", { mailer_autoconfirm: "false" }],
    ["a null field", { mailer_autoconfirm: null }],
    ["a null body", null],
    ["HTML", "<html>SENTINEL</html>"],
    ["an empty body", ""],
  ])("cannot be read: %s", async (_what, body) => {
    const r = await check(reply(body));
    expect(r.checked).toBe(false);
    expect(r.reason).not.toContain("SENTINEL");
  });

  it.each([401, 404, 500, 206])("cannot be read: HTTP %i, even with a good body", async (status) => {
    const r = await check(reply({ mailer_autoconfirm: false }, status));
    expect(r).toEqual({ checked: false, reason: `the Auth settings endpoint answered HTTP ${status}` });
  });

  it("cannot be read: a network error, whose text is not repeated", async () => {
    const r = await check(async () => {
      throw new Error(`getaddrinfo ${REF} ${key}`);
    });
    expect(r).toEqual({ checked: false, reason: "the Auth settings endpoint did not answer" });
  });

  it("cannot be read: an endpoint that hangs is given up on", async () => {
    const hang = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    expect((await check(hang, { timeoutMs: 20 })).checked).toBe(false);
  });

  it("sends the key in the apikey header, never in the URL, and follows no redirect", async () => {
    const calls = [];
    await check(async (...args) => {
      calls.push(args);
      return new Response(JSON.stringify({ mailer_autoconfirm: false }));
    });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(`${url}/auth/v1/settings`);
    expect(calls[0][1]).toMatchObject({ headers: { apikey: key }, redirect: "error" });
  });

  it.each([
    ["no URL", { url: undefined }],
    ["no key", { key: undefined }],
    ["a blank key", { key: "  " }],
    ["plain http", { url: `http://${REF}.supabase.co` }],
    ["the local stack", { url: "http://127.0.0.1:54321" }],
    ["a lookalike host", { url: `https://${REF}.supabase.co.example.test` }],
    ["an unset ref", { url: "https://.supabase.co" }],
    ["a URL with a path", { url: `https://${REF}.supabase.co/rest` }],
    ["a secret key", { key: "sb_secret_synthetic" }],
    ["a service-role JWT", { key: jwt("service_role") }],
    ["a dotted key that is no JWT", { key: "a.b.c" }],
    ["a key with a line break inside", { key: "aaa\nbbb" }],
  ])("sends nothing with %s", async (_what, over) => {
    let sent = 0;
    const r = await check(async () => {
      sent += 1;
      return new Response(JSON.stringify({ mailer_autoconfirm: false }));
    }, over);
    expect(sent).toBe(0);
    expect(r.checked).toBe(false);
    expect(r.reason).toContain("url" in over ? "SUPABASE_URL" : "SUPABASE_ANON_KEY");
    const value = Object.values(over)[0]?.trim();
    if (value) expect(r.reason).not.toContain(value);
  });

  it("accepts a legacy anon JWT, a trailing slash and surrounding whitespace", async () => {
    const r = await check(reply({ mailer_autoconfirm: false }), { url: ` ${url}/\n`, key: `${jwt("anon")}\n` });
    expect(r).toEqual({ checked: true, autoConfirms: false });
  });
});

describe("supabase/config.toml", () => {
  it("requires email confirmation locally, as the hosted projects must (#624)", () => {
    const toml = readFileSync(fileURLToPath(new URL("../supabase/config.toml", import.meta.url)), "utf8").replaceAll("\r\n", "\n");
    const section = toml.split(/^(?=\[)/m).find((part) => part.startsWith("[auth.email]"));
    expect(section).toMatch(/^enable_confirmations = true$/m);
  });
});
