// T-404 — the §17.2 step-2 release preflight: the rules module.
//
// Plan §17.2 step 2 asks for an isolated set of staging resources and says the preflight must reject
// production resource ids in staging. T-404 (docs/tasks/T-404-production-readiness.md) states the
// contract this file implements, in its Contract section: "Preflight is a gate, not a notice: a mismatch
// fails the job and no deploy step runs." The reverse direction (a staging id in a production config) is
// in the same sentence, and it is the direction that turns a mis-set route into a tenant reading the
// wrong database, so it is checked here too rather than left to the release engineer.
//
// What this module does NOT do: reach the network, read a secret, or talk to Cloudflare. The one hosted
// fact it judges (`checkHostedAuth`, #624) comes through a `fetch` the caller passes in. It takes a
// parsed `wrangler.jsonc` and a target environment name and reports findings, so the rule set is
// testable without an account (and without a `wrangler` login, which AGENTS §6 / plan §20.8 keep away
// from a development machine for production anyway).
//
// No real resource ids appear in this file. Hosts are named only through the staging marker test below.

/**
 * `wrangler.jsonc` is JSON with comments and, in principle, trailing content the JSON parser rejects.
 * Stripping is done character-by-character rather than with a regex so that a `//` inside a string
 * (a URL, which this file does contain) is not mistaken for a comment, and so trailing commas are
 * removed only outside strings.
 */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (c === "\n") inLineComment = false;
      else continue;
    }
    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i += 1;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    // Trailing comma before } or ]: JSONC allows it; JSON does not. Only strip outside strings.
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /[ \t\r\n]/.test(text[j])) j += 1;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

/**
 * Bindings each environment must declare before a deploy of that environment is allowed.
 *
 * Staging: what is bound on the staging Worker today. Its Hyperdrive bindings are still an owner T-004
 * step, so `bindings` cannot require them: every staging deploy would fail for a reason that is not a
 * mistake. `stagingHyperdrive` lists them instead: declaring none passes, and once one is declared all are
 * required, so a half-finished or later damaged list is refused. OBJECT_URL_MINT is the app Worker's RPC binding to the extraction Worker's
 * `ObjectUrlMint` entrypoint (#228, ADR-0011), declared in both environments on main. Production: the
 * same names plus the T-404 checklist of Hyperdrive binding names the owner creates before traffic.
 * SESSION_DB, INQUIRY_DB, CONFIG_DB, JOB_DB and BUDGET_DB are all read by code on main. BUDGET_DB is the
 * only path to the budget ledger's own role (#134, T-004): without it `createProductionMeterPort`
 * returns null and every metered call is refused. A test keeps both lists in step with what the real
 * env.staging declares, and `production-lacks-staging-binding` catches a staging binding that
 * production lacks even when nobody remembered to list it here.
 *
 * The extraction Worker (workers/wrangler.jsonc) has its own, shorter list: the names `workers/*.ts`
 * and the gateway's embedder read from `env`, which a test compares with the source. Its staging JOB_DB
 * and the staging embedding names (CONFIG_DB, BUDGET_DB, TOI_WORKERS_AI_ACCOUNT_ID, #552) are owner steps, like
 * staging Hyperdrive above. Its four secrets are not in any config file, so `checkReleaseConfig` cannot
 * see them.
 *
 * `providerSecrets` (#297 D-7) names the model-provider secrets each Worker reads, with what stops while
 * one is unset. They are checked only by `checkProviderSecrets`, against a list the caller supplies. A
 * test compares the names with the gateway's env types.
 */
const EXTRACTION_VARS = ["TOI_STORAGE_BUCKET"];
const WORKERS = {
  "terraoi-web": {
    bindings: {
      staging: ["ASSETS", "WORKER_SELF_REFERENCE", "OBJECT_URL_MINT", "INQUIRY_RATE_LIMITER", "IDENTITY_RATE_LIMITER", "IDENTITY_IP_RATE_LIMITER", "IDENTITY_EMAIL_RATE_LIMITER"],
      production: [
        "ASSETS",
        "WORKER_SELF_REFERENCE",
        "OBJECT_URL_MINT",
        "INQUIRY_RATE_LIMITER",
        "IDENTITY_RATE_LIMITER",
        "IDENTITY_IP_RATE_LIMITER",
        "IDENTITY_EMAIL_RATE_LIMITER",
        "SESSION_DB",
        "CONFIG_DB",
        "JOB_DB",
        "INQUIRY_DB",
        "BUDGET_DB",
      ],
    },
    stagingHyperdrive: ["SESSION_DB", "CONFIG_DB", "JOB_DB", "INQUIRY_DB", "BUDGET_DB"],
    vars: {},
    providerSecrets: {
      TOI_LOCAL_BOX_ACCESS_CLIENT_ID: "the local box is not used",
      TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET: "the local box is not used",
      TOI_WORKERS_AI_TOKEN: "Workers AI is not used",
      TOI_CLAUDE_API_KEY: "Claude is not used",
      TOI_DEEPSEEK_API_KEY: "DeepSeek is not used",
      TOI_OPENROUTER_API_KEY: "OpenRouter is not used",
    },
    isolatedVars: [],
    closed: false,
  },
  "terraoi-extraction": {
    bindings: { staging: [], production: ["JOB_DB", "CONFIG_DB", "BUDGET_DB"] },
    vars: { staging: EXTRACTION_VARS, production: [...EXTRACTION_VARS, "TOI_WORKERS_AI_ACCOUNT_ID"] },
    providerSecrets: { TOI_WORKERS_AI_TOKEN: "index embedding jobs wait" },
    // TOI_SUPABASE_URL is a Worker secret (#656). TOI_STORAGE_BUCKET is the same name in every project.
    isolatedVars: [],
    // ADR-0011: no public surface, so it declares no routes; the web Worker must declare some.
    closed: true,
  },
};

export function requiredBindings(envName, worker = "terraoi-web") {
  return WORKERS[worker]?.bindings[envName] ?? [];
}

/** The Hyperdrive bindings the owner adds to staging together (T-004): all of them, or none yet. */
export function stagingHyperdrive(worker = "terraoi-web") {
  return WORKERS[worker]?.stagingHyperdrive ?? [];
}

export function requiredVars(envName, worker = "terraoi-web") {
  return WORKERS[worker]?.vars[envName] ?? [];
}

export function providerSecrets(worker = "terraoi-web") {
  return Object.keys(WORKERS[worker]?.providerSecrets ?? {});
}

/** What stops while this provider secret is unset. */
export function withoutProviderSecret(name, worker = "terraoi-web") {
  return WORKERS[worker]?.providerSecrets[name];
}

/**
 * The expected provider secrets that are not deployed (#297 D-7). `text` is what
 * `wrangler secret list` prints: a JSON array of `{ name, type }`, names only.
 *
 * Returns `{ checked: true, missing }`, or `{ checked: false, reason }` when the list is absent or not
 * that shape: an unreadable list says nothing about what is missing. A missing secret is a report and
 * never a finding, because D-7 makes it legal (that provider is not registered). Nothing from `text` is
 * returned, not even a parse error, which would quote it: the input might wrongly hold a value.
 */
export function checkProviderSecrets(text, worker = "terraoi-web") {
  const expected = providerSecrets(worker);
  if (expected.length === 0) return { checked: false, reason: "no provider secrets are listed for this Worker" };
  if (typeof text !== "string" || text.trim() === "") return { checked: false, reason: "the list of secret names is empty" };
  let entries;
  try {
    entries = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { checked: false, reason: "the list of secret names is not JSON" };
  }
  if (!Array.isArray(entries) || !entries.every((e) => typeof e?.name === "string" && e.name !== "")) {
    return { checked: false, reason: "the list of secret names is not what `wrangler secret list` prints" };
  }
  const deployed = new Set(entries.map((e) => e.name));
  return { checked: true, missing: expected.filter((name) => !deployed.has(name)) };
}

/**
 * Which Worker a config describes, read from the names it declares rather than from a flag, so the
 * shorter extraction list cannot be applied to the web config by mistake. Every name must agree;
 * anything else gets the web Worker's list, the stricter one.
 */
export function workerOf(config) {
  const names = [config, ...Object.values(config?.env ?? {})].map((block) => block?.name).filter(Boolean);
  const isExtraction = names.length > 0 && names.every((name) => /^terraoi-extraction(-dev|-staging)?$/.test(name));
  return isExtraction ? "terraoi-extraction" : "terraoi-web";
}

/** A host is staging-marked when one of its labels is `staging` or ends in `-staging`. */
function isStagingHost(pattern) {
  const host = pattern.split("/")[0] ?? "";
  return host.split(".").some((label) => label === "staging" || label.endsWith("-staging"));
}

function isStagingName(name) {
  return /(^|-)staging$/.test(String(name ?? ""));
}

// Shapes a value must never have in this file (AGENTS §4.6: no secret, no connection string, not in a
// config, not in a runbook, not in a log). Each shape is matched, not the exact value.
const SECRET_SHAPES = [
  { re: /^postgres(ql)?:\/\//, why: "a connection string" },
  { re: /^eyJ[A-Za-z0-9_-]*\./, why: "a JWT-shaped token" },
  { re: /BEGIN [A-Z ]*PRIVATE KEY/, why: "a private key" },
  { re: /aws_secret_access_key\s*=/, why: "an AWS secret assignment" },
];

// A Supabase project ref is 20 lowercase letters; a `*.supabase.co` URL also names one. Neither belongs
// in a repository file: the reference lives in the Hyperdrive config the owner creates (T-004).
const PROJECT_REF_SHAPES = [
  { re: /\b[a-z]{20}\.supabase\.(co|in)\b/, why: "a Supabase project URL" },
  { re: /\b(?:project_ref|projectRef)\b\s*[:=]/, why: "an inline project reference" },
];

/** Resource-bearing array keys wrangler does not inherit into named environments (default []). */
const RESOURCE_ARRAY_KEYS = [
  "hyperdrive",
  "ratelimits",
  "kv_namespaces",
  "d1_databases",
  "r2_buckets",
  "queues",
  "services",
  "vectorize",
  "workflows",
  "analytics_engine_datasets",
];

/** Angle-bracket placeholders the owner fills later — not real Cloudflare resource ids. */
function isPlaceholder(value) {
  return typeof value === "string" && /^<[^<>]+>$/.test(value.trim());
}

/** The unfilled part of a value: all of it, or a `<LIKE_THIS>` inside it (`<PROD_HOST>/*`). */
function placeholderIn(value) {
  return isPlaceholder(value) ? value.trim() : value.match(/<[A-Z][A-Z0-9_]*>/)?.[0];
}

/** `staging` as a whole word: `knowledge-staging`, `staging.example.test`. */
function hasStagingMarker(value) {
  return /(^|[^a-z0-9])staging([^a-z0-9]|$)/i.test(value);
}

/**
 * Object-valued keys wrangler also does not inherit, with the empty value a named env gets instead.
 * `vars` is the one that bites: a top-level var is not visible in env.staging or env.production.
 */
const NON_INHERITABLE_OBJECTS = {
  vars: () => ({}),
  durable_objects: () => ({ bindings: [] }),
  queues: () => ({ producers: [], consumers: [] }),
};

/**
 * Merge top-level + named env the way wrangler does for the fields this gate cares about:
 * named-env values win; resource arrays, `vars`, `durable_objects` and `queues` that are absent from
 * the named env stay empty (they are `@nonInheritable`), not the top-level value.
 */
export function mergeEnvironment(config, envName) {
  const envs = config?.env ?? {};
  const topLevelIsTarget = envName === "production" && !Object.hasOwn(envs, "production");
  if (topLevelIsTarget) {
    const top = { ...config };
    delete top.env;
    return top;
  }
  const block = envs[envName] ?? {};
  const merged = { ...config, ...block };
  delete merged.env;
  for (const key of RESOURCE_ARRAY_KEYS) {
    if (!Object.hasOwn(block, key)) merged[key] = [];
  }
  for (const [key, empty] of Object.entries(NON_INHERITABLE_OBJECTS)) {
    if (!Object.hasOwn(block, key)) merged[key] = empty();
  }
  return merged;
}

function collectBindings(merged) {
  const names = new Set();
  if (merged.assets?.binding) names.add(merged.assets.binding);
  for (const key of ["hyperdrive", "services", "d1_databases", "kv_namespaces", "r2_buckets", "vectorize", "workflows", "queues"]) {
    const entries = key === "queues" ? [...(merged.queues?.producers ?? []), ...(merged.queues?.consumers ?? [])] : (merged[key] ?? []);
    for (const entry of entries) {
      const name = entry?.binding ?? entry?.script_name ?? entry?.queue;
      if (name) names.add(name);
    }
  }
  for (const entry of merged.ratelimits ?? []) if (entry?.name) names.add(entry.name);
  for (const entry of merged.durable_objects?.bindings ?? []) if (entry?.name) names.add(entry.name);
  for (const entry of merged.analytics_engine_datasets ?? []) if (entry?.binding) names.add(entry.binding);
  return names;
}

/**
 * Cloudflare resource ids that must stay isolated across environments (plan §17.2 step 2).
 * Returns `{ kind, id, binding }` rows; placeholders are still listed so callers can filter.
 */
export function collectResourceIds(source) {
  const found = [];
  const push = (kind, id, binding = "") => {
    if (id === undefined || id === null || id === "") return;
    found.push({ kind, id: String(id), binding: binding || "" });
  };
  for (const entry of source.hyperdrive ?? []) push("hyperdrive", entry?.id ?? entry?.database_id, entry?.binding);
  for (const entry of source.ratelimits ?? []) push("ratelimit", entry?.namespace_id, entry?.name);
  for (const entry of source.kv_namespaces ?? []) push("kv", entry?.id, entry?.binding);
  for (const entry of source.d1_databases ?? []) push("d1", entry?.database_id ?? entry?.id, entry?.binding);
  for (const entry of source.r2_buckets ?? []) push("r2", entry?.bucket_name ?? entry?.id, entry?.binding);
  for (const entry of source.queues?.producers ?? []) push("queue", entry?.queue, entry?.binding);
  for (const entry of source.queues?.consumers ?? []) push("queue", entry?.queue, entry?.binding);
  return found;
}

function topLevelResourceSource(config) {
  const top = { ...(config ?? {}) };
  delete top.env;
  return top;
}

function stringValues(value, keyHint = "") {
  const found = [];
  if (typeof value === "string") found.push({ key: keyHint, value });
  else if (Array.isArray(value)) value.forEach((v, i) => found.push(...stringValues(v, keyHint || String(i))));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) found.push(...stringValues(v, k));
  }
  return found;
}

/**
 * The gate. `config` is a parsed `wrangler.jsonc`; `envName` is the environment about to be deployed.
 * Returns `{ ok, findings }`, each finding `{ rule, env, detail }` so a CI log can point at the rule
 * rather than at a stack trace.
 */
export function checkReleaseConfig(config, envName) {
  const findings = [];
  const add = (rule, detail) => findings.push({ rule, env: envName, detail });

  const envs = config?.env ?? {};
  // Before T-404 and #466 the top level of this repository's config *was* the production deployment and
  // `env.staging` the override. Since #466 the top level is a `-dev` Worker and production is
  // `env.production` only. A config with no `env.production` block is still accepted as a target, as
  // the top level — and it is then the *least* specified one, which the rule below reports.
  const topLevelIsTarget = envName === "production" && !Object.hasOwn(envs, "production");
  if (!Object.hasOwn(envs, envName) && !topLevelIsTarget) {
    // Passing silently because there is nothing to check is the zero-step-passes failure COORDINATION
    // #100 rules out; a typo in the environment name must fail the job.
    add("unknown-environment", `no environment "${envName}" in the wrangler config (known: ${Object.keys(envs).join(", ") || "none"})`);
    return { ok: false, findings };
  }

  if (topLevelIsTarget) {
    add("production-has-no-env-block", "production is inheriting the top-level config; T-404 gives it an explicit env.production block so a staging value can never leak into it");
  }

  const merged = mergeEnvironment(config, envName);
  // #466: the top level is now a non-production `-dev` Worker, so the production name is env.production's
  // when that block exists; the top-level name is the fallback for a config that has no such block.
  const productionName = envs.production?.name ?? config.name;
  const routes = merged.routes ?? [];
  const envBlock = topLevelIsTarget ? {} : (envs[envName] ?? {});
  const worker = workerOf(config);
  const { closed, isolatedVars } = WORKERS[worker];

  if (closed) {
    const declaredRoutes = [...routes, ...(merged.route ? [merged.route] : [])];
    for (const route of declaredRoutes) add("route-on-closed-worker", String(route?.pattern ?? route));
  } else if (routes.length === 0) {
    // No routes means the Worker answers only on workers.dev/preview URLs, which plan §4.1 forbids as
    // a tenant entry point — and a deploy that changes nothing looks like a success without this rule.
    add("no-routes-declared", `${envName} declares 0 routes, so nothing new would be reachable`);
  }

  for (const route of routes) {
    const pattern = route?.pattern ?? "";
    if (envName === "staging" && !isStagingHost(pattern)) add("staging-route-is-production", pattern);
    if (envName === "production" && isStagingHost(pattern)) add("production-route-is-staging", pattern);
  }

  if (envName === "staging") {
    if (merged.name === productionName) add("staging-uses-production-worker-name", `${productionName} is the production Worker name`);
    if (isStagingName(productionName)) add("production-worker-name-is-staging-shaped", `${productionName} looks like a staging Worker`);
  }
  if (envName === "production" && isStagingName(merged.name)) {
    add("production-uses-staging-worker-name", `${merged.name} is a staging Worker name`);
  }

  // Service bindings are the quiet cross-environment path: an inherited top-level `services` entry
  // aims a staging Worker at the production Worker, and it looks like a successful deploy. Any target
  // without the staging marker counts, not only the web Worker's own name: OBJECT_URL_MINT aimed at
  // `terraoi-extraction` would hand staging the production extraction Worker's service-role path.
  for (const entry of merged.services ?? []) {
    const target = entry?.service;
    if (!target) continue;
    if (envName === "staging" && (target === productionName || !isStagingName(target))) {
      add("staging-service-points-at-production-worker", `${entry.binding} → ${target}`);
    }
    if (envName === "production" && isStagingName(target)) {
      add("production-service-points-at-staging-worker", `${entry.binding} → ${target}`);
    }
  }

  const declared = collectBindings(merged);
  const together = envName === "staging" ? stagingHyperdrive(worker) : [];
  const expected = [...requiredBindings(envName, worker), ...(together.some((name) => declared.has(name)) ? together : [])];
  for (const binding of expected) {
    if (!declared.has(binding)) add("missing-binding", binding);
  }
  for (const name of requiredVars(envName, worker)) {
    if (!Object.hasOwn(merged.vars ?? {}, name)) add("missing-var", name);
  }
  // #656: TOI_SUPABASE_URL is a Worker secret. Declaring it as a var would replace that secret on deploy.
  if (worker === "terraoi-extraction" && Object.hasOwn(merged.vars ?? {}, "TOI_SUPABASE_URL")) {
    add("secret-declared-as-var", "TOI_SUPABASE_URL");
  }

  // A var that names one environment's project must differ between the two. An empty value is the
  // owner's line to set, not a shared one. The value itself is never printed.
  const other = envName === "production" ? "staging" : "production";
  for (const name of isolatedVars) {
    const value = merged.vars?.[name];
    if (value && value === envs[other]?.vars?.[name]) add(`${envName}-reuses-${other}-var`, name);
  }

  // Parity: every binding and var name staging declares needs a production counterpart, because main
  // keeps adding bindings to env.staging and a production block written earlier would silently lack
  // them (wrangler replaces the array; nothing is inherited). A service binding must also name the
  // same entrypoint, or the RPC call lands on a class that does not exist.
  if (envName === "production" && Object.hasOwn(envs, "staging")) {
    const staging = mergeEnvironment(config, "staging");
    for (const name of collectBindings(staging)) {
      if (!declared.has(name)) add("production-lacks-staging-binding", name);
    }
    for (const name of Object.keys(staging.vars ?? {})) {
      if (!Object.hasOwn(merged.vars ?? {}, name)) add("production-lacks-staging-var", name);
    }
    for (const entry of staging.services ?? []) {
      const counterpart = (merged.services ?? []).find((s) => s?.binding === entry?.binding);
      if (counterpart && (counterpart.entrypoint ?? "") !== (entry.entrypoint ?? "")) {
        add(
          "service-entrypoint-differs",
          `${entry.binding}: production entrypoint ${counterpart.entrypoint ?? "(none)"} vs staging ${entry.entrypoint ?? "(none)"}`,
        );
      }
    }
  }

  // Plan §17.2 step 2: resource ids must be isolated. Placeholders (`<LIKE_THIS>`) are exempt from this
  // comparison only; one left in the target environment is refused by `placeholder-in-target` below.
  const topSource = topLevelResourceSource(config);
  const topIds = collectResourceIds(topSource).filter((r) => !isPlaceholder(r.id));
  // Production's declared resource arrays when env.production exists; otherwise the top level is production.
  const productionResourceIds = (
    Object.hasOwn(envs, "production") ? collectResourceIds(envs.production) : topIds
  ).filter((r) => !isPlaceholder(r.id));
  const stagingResourceIds = (
    Object.hasOwn(envs, "staging") ? collectResourceIds(envs.staging) : []
  ).filter((r) => !isPlaceholder(r.id));

  if (envName === "staging") {
    for (const key of RESOURCE_ARRAY_KEYS) {
      if (Object.hasOwn(envBlock, key)) continue;
      const inherited = collectResourceIds({ [key]: topSource[key] }).filter((r) => !isPlaceholder(r.id));
      for (const row of inherited) {
        add(
          "staging-inherits-toplevel-resource-id",
          `${row.kind} ${row.binding || "(unnamed)"} id ${row.id} would come from the top level because env.staging omits ${key}`,
        );
      }
    }
    const forbidden = new Set([...topIds, ...productionResourceIds].map((r) => `${r.kind}:${r.id}`));
    for (const row of collectResourceIds(envBlock).filter((r) => !isPlaceholder(r.id))) {
      if (forbidden.has(`${row.kind}:${row.id}`)) {
        add(
          "staging-reuses-production-resource-id",
          `${row.kind} ${row.binding || "(unnamed)"} id ${row.id} is also a top-level/production resource id`,
        );
      }
    }
  }

  if (envName === "production") {
    const forbidden = new Set(stagingResourceIds.map((r) => `${r.kind}:${r.id}`));
    for (const row of collectResourceIds(merged).filter((r) => !isPlaceholder(r.id))) {
      if (forbidden.has(`${row.kind}:${row.id}`)) {
        add(
          "production-reuses-staging-resource-id",
          `${row.kind} ${row.binding || "(unnamed)"} id ${row.id} is also a staging resource id`,
        );
      }
      if (hasStagingMarker(row.id)) add("staging-value-in-production", `${row.kind} ${row.binding || "(unnamed)"}`);
    }
    for (const { key, value } of stringValues(merged.vars)) {
      if (!isPlaceholder(value) && hasStagingMarker(value)) add("staging-value-in-production", `var ${key}`);
    }
  }

  // Secret shapes over every string in the merged environment — including hyperdrive
  // localConnectionString — not only vars or credential-named keys (AGENTS §4.6). The top level is
  // scanned too: it is not inherited (vars especially), but a value in it is still in the repository.
  const scanned = [...stringValues(merged), ...stringValues(topSource)];
  const reported = new Set();
  const report = (rule, detail) => {
    if (reported.has(`${rule}|${detail}`)) return;
    reported.add(`${rule}|${detail}`);
    add(rule, detail);
  };
  // A placeholder in the environment being deployed is a value the owner has not filled (#465). Only
  // the target is scanned: production's unfilled ids must not stop a staging deploy.
  for (const { key, value } of stringValues(merged)) {
    const placeholder = placeholderIn(value);
    if (placeholder) report("placeholder-in-target", `${key || "a value"} is still ${placeholder}`);
  }
  for (const { key, value } of scanned) {
    for (const { re, why } of SECRET_SHAPES) {
      if (re.test(value)) report("secret-shaped-var", `${key || "a value"} holds ${why}`);
    }
  }
  for (const { key, value } of scanned) {
    for (const { re, why } of PROJECT_REF_SHAPES) {
      if (re.test(value)) report("project-ref-in-config", `${key || "a value"} names ${why}`);
    }
  }

  return { ok: findings.length === 0, findings };
}

const HOSTED_PROJECT_URL = /^https:\/\/[a-z]{20}\.supabase\.co\/?$/;

/** The rule every reader of SUPABASE_ANON_KEY applies (FAQ-0027): no secret key, no JWT but an anon one. */
function isPublishableKey(key) {
  if (!/^[\x21-\x7e]+$/.test(key) || key.startsWith("sb_secret_")) return false;
  if (!key.includes(".")) return true;
  const parts = key.split(".");
  if (parts.length !== 3 || parts.includes("")) return false;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))?.role === "anon";
  } catch {
    return false;
  }
}

/**
 * Whether the hosted project confirms an email address without mailing it (#624). An invitation claim
 * trusts `auth.users.email_confirmed_at` (ADR-0003 §3c), which proves who owns the address only while this is off.
 *
 * Supabase Auth reports it as `mailer_autoconfirm` on its public settings endpoint:
 * https://github.com/supabase/auth/blob/master/internal/api/settings.go and `/settings` in that
 * repository's openapi.yaml, which asks for the `apikey` header. The publishable key is enough.
 *
 * The caller supplies `fetchImpl`, so this module still opens no connection of its own. Returns
 * `{ checked: true, autoConfirms }`, or `{ checked: false, reason }` for anything but a clear yes or no.
 * A reason never repeats the URL, the key, the reply or an error's text.
 */
export async function checkHostedAuth({ url, key, fetchImpl, timeoutMs = 10_000 }) {
  const unread = (reason) => ({ checked: false, reason });
  const project = url?.trim() ?? "";
  const apikey = key?.trim() ?? "";
  if (!HOSTED_PROJECT_URL.test(project)) return unread("SUPABASE_URL is not set to a hosted project root (https://<ref>.supabase.co)");
  if (!isPublishableKey(apikey)) return unread("SUPABASE_ANON_KEY is not set to a publishable (anon) key");
  let body;
  try {
    const response = await fetchImpl(`${project.replace(/\/$/, "")}/auth/v1/settings`, {
      headers: { apikey },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return unread(`the Auth settings endpoint answered HTTP ${response.status}`);
    body = await response.text();
  } catch {
    return unread("the Auth settings endpoint did not answer");
  }
  let autoConfirms;
  try {
    autoConfirms = JSON.parse(body)?.mailer_autoconfirm;
  } catch {
    return unread("the Auth settings reply is not JSON");
  }
  if (typeof autoConfirms !== "boolean") return unread("the Auth settings reply has no true or false mailer_autoconfirm");
  return { checked: true, autoConfirms };
}
