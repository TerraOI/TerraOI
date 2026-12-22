// T-404 — the Worker rollback helper (§17.2 step 5, "keep a known compatible artifact").
//
// What this is: a small module that lists the Worker versions for one environment and rolls back to a
// version that is on that list. What it is not: a deploy tool, and not something that runs against
// production from a development machine — plan §20.8 and AGENTS §6 keep production writes with the owner,
// and the packet limits execution here to `--env staging`.
//
// The design rule that follows from §17.2 is that a rollback **names** an artifact: "Rollback is an app
// artifact plus an index generation, never 'the last deploy'." So there is no `--to-previous`, no
// `latest`, and no rollback to a version id that the listing does not contain. A typo'd version id
// against a real account would otherwise be the command that "worked" and changed nothing.
//
// `exec` is injected (the CLI passes node:child_process), which is what makes the whole module testable
// without Cloudflare credentials — and what keeps a test from ever deploying anything.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const KNOWN_ENVIRONMENTS = ["staging", "production"];

// The two Workers this repository deploys, and the environments each config declares. The web Worker
// is `wrangler.jsonc` (found by wrangler in the repo root, so no --config); the extraction Worker is
// `workers/wrangler.jsonc`. That config gained env.production in #466 (its top level is now the
// non-production `terraoi-extraction-dev`), but this helper still lists only staging for it: widening
// it to production is a separate, reviewed change, and the runbook gives the owner's hand command.
const WORKERS = {
  web: { configArgs: [], environments: KNOWN_ENVIRONMENTS },
  extraction: { configArgs: ["--config", "workers/wrangler.jsonc"], environments: ["staging"] },
};

// The runbook's proposed retention (T-404 "Assumed, decision owed": three versions and the last two
// published generations). It stays a default until the `workers/` deployment makes it a setting.
const DEFAULT_DEPTH = 3;

const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_ROLLBACK_MESSAGE = "TerraOI runbook rollback (named version id)";

export class RollbackError extends Error {
  constructor(rule, detail) {
    super(`${rule}: ${detail}`);
    this.name = "RollbackError";
    this.rule = rule;
    this.detail = detail;
  }
}

/**
 * Resolve the repo's wrangler so PATH is not required (and `pnpm exec` is not assumed). This is the
 * package's JS entry, not the `node_modules/.bin` shim: on Windows the shim is a .CMD file, which only
 * runs through cmd.exe, and cmd.exe re-splits and re-interprets the arguments.
 */
export function resolveWranglerBin(fromDir = process.cwd()) {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", "wrangler", "bin", "wrangler.js");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "wrangler";
}

const isNodeScript = (bin) => bin.endsWith(".js");

/** Run wrangler without a shell on every platform, so each argument arrives exactly as it was built. */
export function execWrangler(bin, ...args) {
  const [file, argv] = isNodeScript(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  return execFileSync(file, argv, { encoding: "utf8", shell: false });
}

/**
 * One argument as bash and PowerShell both read it, or undefined when they share no form (bash and
 * PowerShell escape an embedded quote differently, and PowerShell also treats curly quotes as quotes).
 */
function quoteForBothShells(arg) {
  if (/^[\w./:=-]+$/.test(arg)) return arg;
  if (arg === "" || /["\u2018-\u201f\r\n]|\\$/.test(arg)) return undefined;
  if (!arg.includes("'")) return `'${arg}'`;
  return /[$`!]|\\\\/.test(arg) ? undefined : `"${arg}"`;
}

/** The command as one line to paste into PowerShell or bash; never a line that would run differently. */
export function formatCommand([bin, ...args]) {
  const argv = isNodeScript(bin) ? ["node", bin, ...args] : [bin, ...args];
  const quoted = argv.map(quoteForBothShells);
  return quoted.includes(undefined) ? `(not pasteable, argument list) ${JSON.stringify(argv)}` : quoted.join(" ");
}

/** Which Worker a command targets: `web` (default) or `extraction`. Anything else is refused. */
export function workerTarget(worker = "web") {
  const target = Object.hasOwn(WORKERS, worker) ? WORKERS[worker] : undefined;
  if (!target) {
    throw new RollbackError("unknown worker", `"${worker}" is not one of ${Object.keys(WORKERS).join(", ")}`);
  }
  return { worker, configArgs: [...target.configArgs], environments: [...target.environments] };
}

/** Environment names the target Worker's config knows. A typo must not answer "no versions". */
export function assertKnownEnvironment(env, worker = "web") {
  const { environments } = workerTarget(worker);
  if (!environments.includes(env)) {
    throw new RollbackError(
      "unknown environment",
      `"${env}" is not one of ${environments.join(", ")} for the ${worker} Worker — fix the name before reading the listing`,
    );
  }
  return env;
}

/**
 * Production is the owner's (§20.8). The module can be told explicitly, because the same code path is
 * what the owner will use by hand; the default refuses so that an agent cannot reach it by omission.
 */
export function assertEnvironmentAllowed(env, { allowProduction = false, worker = "web" } = {}) {
  assertKnownEnvironment(env, worker);
  if (env === "production" && !allowProduction) {
    throw new RollbackError(
      "owner-only",
      "production rollback needs an explicit --allow-production and an owner: plan §20.8 keeps production writes off a development machine, and this packet rehearses on staging only",
    );
  }
  return env;
}

/** `latest`, `current`, a bare prefix and anything shell-shaped are all refused. */
export function assertVersionId(versionId) {
  if (typeof versionId !== "string" || !VERSION_ID.test(versionId)) {
    throw new RollbackError("version id", `"${versionId}" is not a UUID-shaped Worker version id — take it from the listing, never from memory`);
  }
  return versionId;
}

/**
 * Parse `wrangler deployments list --json` for wrangler 4.157.x.
 *
 * Real shape (wrangler 4.157.0): a top-level array of deployments, each
 * `{ id, created_on, versions: [{ version_id, percentage }] }`. Timestamps live on the deployment;
 * versions do not carry `created_on` or git revision in this listing. "Serving" is the newest
 * deployment's 100%-traffic version (or its highest-percentage version if none is 100).
 */
export function parseDeploymentsList(raw, env) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (problem) {
    throw new RollbackError("unreadable listing", `wrangler printed something that is not JSON for --env ${env}: ${problem.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new RollbackError(
      "unreadable listing",
      `wrangler deployments list --json for --env ${env} must be a top-level array (wrangler 4); got ${parsed === null ? "null" : typeof parsed}`,
    );
  }
  if (parsed.length === 0) {
    throw new RollbackError(
      "empty listing",
      `wrangler listed 0 deployments for known environment ${env}; refusing rather than treating an empty account as success`,
    );
  }

  const versions = [];
  for (const deployment of parsed) {
    if (!deployment || typeof deployment !== "object") continue;
    const createdOn = deployment.created_on ?? "";
    const deploymentId = deployment.id ?? "";
    for (const version of deployment.versions ?? []) {
      if (!version?.version_id) continue;
      versions.push({
        versionId: version.version_id,
        createdOn,
        percentage: typeof version.percentage === "number" ? version.percentage : 0,
        revision: "",
        deploymentId,
      });
    }
  }
  if (versions.length === 0) {
    throw new RollbackError(
      "unreadable listing",
      `wrangler listed deployments for --env ${env} but none carried a version_id`,
    );
  }

  // Newest deployment first; within a deployment, higher traffic share first.
  versions.sort((a, b) => {
    if (a.createdOn !== b.createdOn) return a.createdOn < b.createdOn ? 1 : -1;
    return b.percentage - a.percentage;
  });
  return versions;
}

export function listVersions({ exec, wranglerBin = resolveWranglerBin(), worker = "web" }, env) {
  const { configArgs } = workerTarget(worker);
  assertKnownEnvironment(env, worker);
  const raw = exec(wranglerBin, "deployments", "list", ...configArgs, "--env", env, "--json");
  return parseDeploymentsList(raw, env);
}

export function recentVersions(versions, limit = DEFAULT_DEPTH) {
  if (!Number.isInteger(limit) || limit < 1) throw new RollbackError("bad depth", `retention depth must be a positive integer, got ${limit}`);
  // One row per version id, keeping the newest deployment appearance.
  const seen = new Set();
  const unique = [];
  for (const v of versions) {
    if (seen.has(v.versionId)) continue;
    seen.add(v.versionId);
    unique.push(v);
  }
  return unique.slice(0, limit);
}

/** The version currently serving: newest deployment's 100% version, else its highest percentage. */
export function servingVersionId(versions) {
  if (!versions.length) return undefined;
  const newestCreated = versions[0].createdOn;
  const onNewest = versions.filter((v) => v.createdOn === newestCreated);
  const full = onNewest.find((v) => v.percentage === 100);
  return (full ?? onNewest[0])?.versionId;
}

export function rollbackCommand({ env, versionId, message = DEFAULT_ROLLBACK_MESSAGE, wranglerBin = "wrangler", worker = "web" }) {
  const { configArgs } = workerTarget(worker);
  assertKnownEnvironment(env, worker);
  assertVersionId(versionId);
  // wrangler 4.157: `wrangler rollback <version-id> [--config …] --env … --message … --yes`
  // (there is no `wrangler deployments rollback`).
  return [wranglerBin, "rollback", versionId, ...configArgs, "--env", env, "--message", message, "--yes"];
}

/**
 * The one entry point the CLI and the runbook use. Dry-run by default: the rehearsal value is in seeing
 * the exact command, and an accidental deploy during a rehearsal is worse than no rehearsal.
 */
export function rollbackVersion(
  { exec, wranglerBin = resolveWranglerBin() },
  { env, versionId, worker = "web", dryRun = true, allowProduction = false, depth = DEFAULT_DEPTH, message = DEFAULT_ROLLBACK_MESSAGE } = {},
) {
  assertEnvironmentAllowed(env, { allowProduction, worker });
  assertVersionId(versionId);

  const versions = listVersions({ exec, wranglerBin, worker }, env);
  const retained = recentVersions(versions, depth);
  const chosen = versions.find((v) => v.versionId === versionId);
  if (!chosen) {
    throw new RollbackError(
      "not among the listed versions",
      `${versionId} is not on the ${versions.length} version(s) wrangler listed for ${env}; the retained set is ${retained.map((v) => v.versionId).join(", ") || "empty"}`,
    );
  }
  if (servingVersionId(versions) === versionId) {
    throw new RollbackError(
      "already serving",
      `${versionId} is the version ${env} serves now; rolling back to it changes nothing and would be read as a fix`,
    );
  }

  const command = rollbackCommand({ env, versionId, message, wranglerBin, worker });
  if (dryRun) return { dryRun: true, command, target: chosen, retained };

  const output = exec(...command);
  return { dryRun: false, command, target: chosen, output, retained };
}

// ── CLI ────────────────────────────────────────────────────────────────────────────────────────
// Usage (the runbook quotes these exact lines; run from the repository root):
//   node scripts/workers-rollback.mjs --env staging --list
//   node scripts/workers-rollback.mjs --env staging --to <version-id>                 # dry-run: prints the command
//   node scripts/workers-rollback.mjs --env staging --to <version-id> --execute       # the rehearsal step
//   add `--worker extraction` to target workers/wrangler.jsonc (terraoi-extraction-staging)
// Exit codes: 0 ok · 1 refused (a rule above stopped it) · 2 usage
const USAGE =
  "usage: node scripts/workers-rollback.mjs [--worker web|extraction] --env staging --list | --to <version-id> [--execute] [--allow-production] [--depth N]";

function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const env = flag("env");
  const target = flag("to");
  if (!env || (!target && !argv.includes("--list"))) {
    console.error(USAGE);
    process.exit(2);
  }

  const wranglerBin = resolveWranglerBin(dirname(fileURLToPath(import.meta.url)));
  const exec = execWrangler;
  const depth = Number(flag("depth") ?? DEFAULT_DEPTH);
  const worker = flag("worker") ?? "web";
  try {
    if (!target) {
      const versions = listVersions({ exec, wranglerBin, worker }, env);
      for (const v of recentVersions(versions, depth)) {
        console.log(`${v.versionId}  ${v.createdOn}  ${v.percentage}%`);
      }
      console.log(`(${versions.length} version row(s) listed for the ${worker} Worker in ${env}; ${DEFAULT_DEPTH} retained by the runbook's proposed depth)`);
      return;
    }
    const result = rollbackVersion({ exec, wranglerBin }, {
      env,
      worker,
      versionId: target,
      dryRun: !argv.includes("--execute"),
      allowProduction: argv.includes("--allow-production"),
      depth,
    });
    console.log(`${result.dryRun ? "dry-run, nothing executed:" : "executed:"} ${formatCommand(result.command)}`);
    console.log(`target ${result.target.versionId} (${result.target.createdOn}${result.target.percentage ? ` ${result.target.percentage}%` : ""})`);
    if (!result.dryRun) console.log(String(result.output ?? "").trim());
  } catch (problem) {
    if (problem instanceof RollbackError) {
      console.error(`refused — ${problem.message}`);
      process.exit(1);
    }
    console.error(`failed — ${problem.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
