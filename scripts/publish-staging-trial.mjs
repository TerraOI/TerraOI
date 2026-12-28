#!/usr/bin/env node
// T-312 / T-117 D-5 (#297 ruling, 2026-12-22): the staging-only trial publication, an exception to F36.
//
// Chat serves only `published` releases, and F36 publishes none without a passing eval run and the
// owner's approval. So that chat can be tested end to end before eval cases are approved, the owner,
// and only the owner, may publish one named version on the STAGING project with this script. It is not
// in a migration, no workflow calls it, and a trial is not evidence for F36 or M1-PILOT.
//
// How the target is identified. All three must hold:
//   1. before any connection: the SHA-256 of SUPABASE_STAGING_PROJECT_REF must equal the hash pinned
//      below. This stops a wrong project, including production's ref in the staging variable, provided
//      the owner pinned the right one. While no hash is pinned, every run refuses;
//   2. before any connection: the DSN must address that project, by its Supabase host or pooler user;
//   3. in the transaction, before any write: the database must hold at least one tenant host, and
//      wrangler.jsonc must route every one of them under env.staging.
// The repo holds the hash and not the ref (release-preflight.mjs refuses a ref in config). A ref is 20
// random letters, so in practice the hash does not reveal it; someone who already has the ref can
// confirm it. The hash is a guard against mistakes, not an access control.
// The DSN is parsed once, here, and the driver gets the parsed parts, so what was checked is what is
// dialled. The server's certificate and host name are verified against Supabase's CA before the login is
// sent (#873, owner-db.mjs). Neither the DSN nor the ref is ever printed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import postgres from "postgres";

import { DatabaseCaError, verifiedTls } from "./owner-db.mjs";
import { parseJsonc } from "./release-preflight.mjs";

/**
 * SHA-256 (lowercase hex) of the staging project's ref. The owner approved pinning one on 2026-12-22. null means
 * not pinned yet. The owner produces it with --print-ref-hash and commits it by PR (scripts/README.md).
 */
export const STAGING_PROJECT_REF_SHA256 = null;

const USAGE = [
  "usage: node scripts/publish-staging-trial.mjs --expert <key> --version <exact-version> --reason <text> [--apply]",
  "       node scripts/publish-staging-trial.mjs --print-ref-hash",
  "",
  "owner only, staging only (#297 D-5). Without --apply it is a dry run in a read-only transaction.",
  "a trial permanently uses up the version on staging for the gated F36 publication, so prefer a",
  "version registered only for the trial.",
  "--print-ref-hash connects to nothing and prints only the SHA-256 of SUPABASE_STAGING_PROJECT_REF.",
  "reads, and never prints:",
  "  SUPABASE_STAGING_PROJECT_REF   the staging project's ref",
  "  OWNER_DB_URL                   the staging project's owner DSN (direct or pooler), password included;",
  "                                 the only query parameter accepted is sslmode, as require",
  "                                 or verify-full. The certificate is verified either way",
  "  SUPABASE_DB_CA_FILE            the CA certificate file from the Supabase dashboard",
].join("\n");

const FLAGS = { "--expert": "expertKey", "--version": "version", "--reason": "reason" };
// The expert_definitions key and version CHECKs (20261120218000_experts_and_prompts.sql).
const EXPERT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REASON_MAX = 500;

/** Messages never echo an argument: a DSN pasted in the wrong place must not reach the terminal log. */
export function parseArgs(argv) {
  const errors = [];
  const request = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--apply") {
      request.apply = true;
    } else if (!Object.hasOwn(FLAGS, flag)) {
      errors.push(`argument ${i + 1} is not a flag this script knows`);
    } else if (FLAGS[flag] in request) {
      errors.push(`${flag} given more than once`);
    } else if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) {
      errors.push(`${flag} needs a value`);
    } else {
      request[FLAGS[flag]] = argv[i + 1].trim();
      i += 1;
    }
  }
  if (!EXPERT_KEY.test(request.expertKey ?? "")) errors.push("--expert is required, as an exact expert key such as uav-expert");
  if (!VERSION.test(request.version ?? "")) errors.push("--version is required, as one exact version such as 1.0.0");
  const reason = request.reason ?? "";
  if (reason === "") errors.push("--reason is required: it goes in the docs/status/ record");
  else if (reason.length > REASON_MAX || /\p{Cc}/u.test(reason)) errors.push(`--reason must be one line of at most ${REASON_MAX} characters`);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, request };
}

const REF_PROBLEM = "SUPABASE_STAGING_PROJECT_REF must hold the staging project's ref (20 lowercase letters)";

function readRef(env) {
  const ref = (env.SUPABASE_STAGING_PROJECT_REF ?? "").trim();
  return /^[a-z]{20}$/.test(ref) ? ref : null;
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** The staging project's ref, only if it is the one pinned here. Before any connection. */
export function checkStagingRef(env, pinnedRefHash) {
  const refuse = (error) => ({ ok: false, error });
  if (!/^[0-9a-f]{64}$/.test(pinnedRefHash ?? "")) {
    return refuse("STAGING_PROJECT_REF_SHA256 is not set to a valid hash in scripts/publish-staging-trial.mjs, so staging cannot be identified. The owner checks the staging project's ref in the Supabase dashboard, runs that script with --print-ref-hash, and commits the hash by PR (scripts/README.md)");
  }
  const ref = readRef(env);
  if (!ref) return refuse(REF_PROBLEM);
  if (sha256(ref) !== pinnedRefHash) return refuse("SUPABASE_STAGING_PROJECT_REF is not the staging project pinned in scripts/publish-staging-trial.mjs (STAGING_PROJECT_REF_SHA256)");
  return { ok: true, ref };
}

/** Accepts the DSN only if it addresses exactly the pinned project, which the ref variable must name. */
export function identifyStaging(env, pinnedRefHash) {
  const refuse = (error) => ({ ok: false, error });
  const staging = checkStagingRef(env, pinnedRefHash);
  if (!staging.ok) return staging;
  const { ref } = staging;
  const raw = (env.OWNER_DB_URL ?? "").trim();
  if (raw === "") return refuse("OWNER_DB_URL is not set. It must hold the staging project's owner DSN");

  let url;
  let username;
  let password;
  let database;
  try {
    url = new URL(raw);
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return refuse("OWNER_DB_URL is not a valid Postgres DSN");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !username || !password || !database || url.hash || url.port === "0") {
    return refuse("OWNER_DB_URL must be a Postgres DSN with a user, a password and a database (percent-encode special characters)");
  }
  // Any other parameter could redirect the connection (host, user, options) after this check.
  if (![...url.searchParams].every(([key, value]) => key === "sslmode" && ["require", "verify-full"].includes(value))) {
    return refuse("OWNER_DB_URL may carry no query parameter except sslmode=require or sslmode=verify-full");
  }
  const direct = url.hostname === `db.${ref}.supabase.co`;
  const pooled = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) && /^[^.]+\.[a-z]{20}$/.test(username) && username.endsWith(`.${ref}`);
  if (!direct && !pooled) return refuse("OWNER_DB_URL does not address the project SUPABASE_STAGING_PROJECT_REF names, so the target is not identified as staging");

  return { ok: true, secrets: [ref, password, url.password], target: { host: url.hostname, port: Number(url.port || 5432), username, password, database } };
}

const readWrangler = () => parseJsonc(readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8"));

const routeHosts = (config, name) => (config?.env?.[name]?.routes ?? []).map((r) => (typeof r === "string" ? r : r.pattern).split("/")[0]);

/** A reason to stop that is safe to print. Thrown inside the transaction, so it also rolls it back. */
class Refusal extends Error {}

/**
 * An allowlist: one host outside env.staging is enough to refuse, because env.production.routes may be
 * empty and one stray staging host must not make a production database pass. The host is not printed.
 */
async function assertStagingDatabase(query, routes) {
  const hosts = (await query("select host from public.tenant_domains")).map((r) => r.host);
  if (hosts.length === 0) {
    throw new Refusal("this database holds no tenant host, so it is not identified as staging by a host wrangler.jsonc routes under env.staging. Provision a staging tenant first (scripts/provision-tenant.mjs)");
  }
  const unexpected = hosts.filter((h) => !routes.staging.includes(h) || routes.production.includes(h)).length;
  if (unexpected > 0) {
    throw new Refusal(
      `${unexpected} of this database's ${hosts.length} tenant host(s) are not routed only under env.staging in wrangler.jsonc, so it is not identified as staging. ` +
        "If this really is staging, add the missing env.staging route or remove the host; the rule is not loosened for it",
    );
  }
}

async function loadRelease(query, { expertKey, version, apply }) {
  const [row] = await query(
    "select ed.status, ed.published_at, ed.prompt_template_id as prompt_id, ed.prompt_template_version as prompt_version, pt.status as prompt_status " +
      "from public.expert_definitions ed " +
      "join public.prompt_templates pt on pt.id = ed.prompt_template_id and pt.version = ed.prompt_template_version " +
      `where ed.expert_key = $1 and ed.version = $2${apply ? " for update" : ""}`,
    [expertKey, version],
  );
  if (!row) throw new Refusal("no such expert version is registered in this database");
  if (row.status === "published") {
    throw new Refusal(`that version is already published since ${isoDate(row.published_at)} (UTC). Nothing to do; if an earlier trial did it, check that docs/status/ records it`);
  }
  if (row.status !== "registered") throw new Refusal(`that version is ${row.status}, and only a registered version can be published`);
  // The insert guard already required a published prompt, so the only other state it can reach is retired.
  if (row.prompt_status !== "published") throw new Refusal(`its prompt is ${row.prompt_status}, so chat could not serve it`);
  return row;
}

/**
 * The only write: the expert status. The guard trigger sets published_at. It never calls F36's gated
 * function and never writes that function's publication record, because a trial has no evidence to
 * record. If F36 adds columns or guards here, change this function to match, and never switch one off.
 */
async function writePublication(query, { expertKey, version }) {
  const experts = await query(
    "update public.expert_definitions set status = 'published' where expert_key = $1 and version = $2 and status = 'registered' returning status, published_at",
    [expertKey, version],
  );
  if (experts.length !== 1 || experts[0].status !== "published" || !experts[0].published_at) {
    throw new Refusal("the expert version did not read back as published");
  }
  return experts[0].published_at;
}

/** Shown by the dry run, after an apply and in the record. The guard trigger makes it permanent. */
const USES_UP = "This permanently uses up that version on staging for the gated F36 publication: it cannot go back to registered, only be withdrawn for good";

const isoDate = (value) => new Date(value).toISOString().slice(0, 10);

/** One row for the evidence register in docs/status/YYYY-Www.md. */
export function trialRecord({ expertKey, version, reason, publishedAt }) {
  const text = reason.replace(/[\\|]/g, "\\$&").replace(/\.$/, "");
  return (
    "| **STAGING TRIAL publication (#297 D-5); not F36 or M1-PILOT evidence** " +
    `| \`${expertKey}\` version \`${version}\` published on the staging project on ${isoDate(publishedAt)} (UTC) | Observed ` +
    `| Reason: ${text}. Published by the owner with \`scripts/publish-staging-trial.mjs\` before eval cases were approved, as an exception to F36. No eval run or approval stands behind it. ${USES_UP} |`
  );
}

/** `target` is identifyStaging's parsed DSN. Tests inject `driver`. */
export function connectWithPostgres(target, env, driver = postgres) {
  const sql = driver({ ...target, ssl: verifiedTls(env), max: 1, prepare: false, onnotice: () => {} });
  return {
    // The driver's own begin(): it holds one connection, and commits only if `fn` resolves.
    transaction: (mode, fn) => sql.begin(mode, (tx) => fn((text, params = []) => tx.unsafe(text, params))),
    end: () => sql.end({ timeout: 5 }),
  };
}

// The digit keeps out Node socket codes with the same shape, such as EPIPE.
const isSqlState = (code) => typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code);

/** Before COMMIT is sent nothing can have changed. Driver text is dropped: it can carry the host, the user or row contents. */
function describeFailure(error) {
  if (error instanceof Refusal) return `${error.message}. Nothing was changed.`;
  if (isSqlState(error?.code)) return `the database refused (${error.code}); the transaction was rolled back and nothing was changed.`;
  return "the connection to the staging database failed before any commit. Nothing was changed.";
}

export async function run({ argv, env, connect = connectWithPostgres, log = console.log, readConfig = readWrangler, pinnedRefHash = STAGING_PROJECT_REF_SHA256 }) {
  if (argv.length === 0 || argv.includes("--help")) {
    log(USAGE);
    return 0;
  }
  const refuse = (...errors) => {
    for (const e of errors) log(`error: ${e}`);
    return 2;
  };

  if (env.CI) return refuse("only the owner runs a trial publication, never CI");
  if (argv.length === 1 && argv[0] === "--print-ref-hash") {
    const ref = readRef(env);
    if (!ref) return refuse(REF_PROBLEM);
    log(sha256(ref));
    return 0;
  }
  const parsed = parseArgs(argv);
  if (!parsed.ok) return refuse(...parsed.errors);
  const { request } = parsed;
  const staging = identifyStaging(env, pinnedRefHash);
  if (!staging.ok) return refuse(staging.error);
  if (staging.secrets.some((s) => request.reason.includes(s))) {
    return refuse("--reason contains the project ref or the password, and it is printed for a public file");
  }
  let routes;
  try {
    const config = readConfig();
    routes = { staging: routeHosts(config, "staging"), production: routeHosts(config, "production") };
  } catch {
    return refuse("wrangler.jsonc could not be read, so the staging hosts are unknown");
  }
  if (routes.staging.length === 0) return refuse("wrangler.jsonc routes no host under env.staging, so staging cannot be identified");

  let client;
  let committing = null; // the publication, once COMMIT is the only step left
  try {
    client = connect(staging.target, env);
    const { release, publishedAt } = await client.transaction(request.apply ? "read write" : "read only", async (query) => {
      await assertStagingDatabase(query, routes);
      const found = await loadRelease(query, request);
      if (!request.apply) return { release: found };
      const written = { release: found, publishedAt: await writePublication(query, request) };
      committing = written;
      return written;
    });

    const name = `${request.expertKey}@${request.version}`;
    const prompt = `${release.prompt_id}@${release.prompt_version}`;
    if (!request.apply) {
      log(`DRY RUN, nothing was changed. --apply would publish ${name} on staging, for every tenant entitled to it.`);
      log(`Its prompt ${prompt} is already published.`);
      log(`${USES_UP}.`);
      log("A version registered only for the trial is the safer choice.");
      return 0;
    }
    log(`published ${name} on staging as a trial (prompt ${prompt}).`);
    log(`${USES_UP}. A version registered only for the trial is the safer choice.`);
    log("Paste this row into the evidence register of this week's docs/status/YYYY-Www.md:");
    log("");
    log(trialRecord({ ...request, publishedAt }));
    return 0;
  } catch (error) {
    if (committing) {
      // Even a SQLSTATE here cannot prove a rollback, so none is claimed.
      log("error: the commit was not confirmed, so the outcome is unknown. Run the same command without --apply.");
      log("If it says it would publish, the commit has not landed so far, and --apply can be run again. Keep the row below until that run succeeds or a dry run says the version is already published.");
      log(`Use the docs/status/ row only if it says the version is already published since ${isoDate(committing.publishedAt)}:`);
      log(trialRecord({ ...request, publishedAt: committing.publishedAt }));
    } else if (error instanceof DatabaseCaError) {
      return refuse(`${error.message}. Nothing was changed.`);
    } else {
      log(`error: ${describeFailure(error)}`);
    }
    return 1;
  } finally {
    // A close failure must not replace the result, and its text can carry connection detail (#357 N3).
    try {
      await client?.end();
    } catch {
      log("warning: the database client did not close cleanly; the result above stands.");
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env });
}
