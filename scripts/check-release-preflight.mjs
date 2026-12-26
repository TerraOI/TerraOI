#!/usr/bin/env node
// CI / release-job entry point for the §17.2 step-2 preflight (T-404).
// Usage: node scripts/check-release-preflight.mjs --env staging
//        node scripts/check-release-preflight.mjs --env production --config wrangler.jsonc
//        node scripts/check-release-preflight.mjs --env production --config workers/wrangler.jsonc
//        pnpm exec wrangler secret list --env production \
//          | node scripts/check-release-preflight.mjs --env production --secrets -
//
// `--secrets <file>` (or `-` for stdin) takes the names `wrangler secret list` prints for the same
// Worker and environment, and reports each expected provider secret that is missing (#297 D-7). This
// script never runs wrangler itself. The report never changes the exit code: a missing provider secret
// is allowed, and that provider is then not used.
//
// `--hosted-auth` asks the hosted Supabase project whether it confirms email addresses without mailing
// them (#624) and refuses if it does. It reads SUPABASE_URL and SUPABASE_ANON_KEY (the publishable key)
// from the environment, never from the command line, and prints neither. The staging deploy and the
// production release pass it. Without it nothing is sent, and the output says the setting was not checked.
//
// Each run checks one Worker, the one the config names (printed in the result): a release of both
// Workers needs both runs.
//
// The rules live in release-preflight.mjs and are tested there; this file only reads the config,
// picks the environment and sets the exit code. It is the "thin CLI" shape scripts/README.md asks for,
// and it is what a release workflow would run *before* any deploy step, which is where the packet's
// negative acceptance test expects it to stop the job.
//
// Exit codes: 0 passed · 1 the gate refused (a real finding) · 2 the check itself could not be run
// (missing argument, unreadable or unparseable config, or an unreadable hosted setting). Distinguishing 1 from 2 matters: "the check
// refused this deploy" and "the check never ran" are different facts for whoever reads the log.
import { readFileSync } from "node:fs";
import {
  checkHostedAuth, checkProviderSecrets, checkReleaseConfig, parseJsonc, providerSecrets, withoutProviderSecret, workerOf,
} from "./release-preflight.mjs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  const joined = argv.find((arg) => arg.startsWith(`--${name}=`));
  return joined === undefined ? undefined : joined.slice(name.length + 3);
};

const env = flag("env") ?? process.env.DEPLOY_ENV;
if (!env) {
  console.error('usage: node scripts/check-release-preflight.mjs --env <environment> [--config wrangler.jsonc] [--secrets <file>|-] [--hosted-auth]');
  process.exit(2);
}

const path = flag("config") ?? "wrangler.jsonc";
let config;
try {
  config = parseJsonc(readFileSync(path, "utf8"));
} catch (problem) {
  console.error(`Release preflight could not run: cannot parse ${path}: ${problem.message}`);
  process.exit(2);
}

const result = checkReleaseConfig(config, env);
const worker = workerOf(config);

/** Prints names from our own list only, never anything read from the input or an error about it. */
function reportProviderSecrets() {
  const label = `Provider secrets for "${env}" (${worker})`;
  const source = flag("secrets");
  let report;
  if (!source) {
    report = { checked: false, reason: "no --secrets list given" };
  } else {
    try {
      report = checkProviderSecrets(readFileSync(source === "-" ? 0 : source, "utf8"), worker);
    } catch {
      report = { checked: false, reason: "the --secrets input cannot be read" };
    }
  }
  if (!report.checked) {
    console.log(`${label}: could not check, ${report.reason}.`);
  } else if (report.missing.length === 0) {
    console.log(`${label}: none missing.`);
  } else {
    console.log(
      `${label}: ${report.missing.length} of ${providerSecrets(worker).length} missing (allowed, does not stop the deploy):\n` +
        report.missing.map((name) => `- ${name}: ${withoutProviderSecret(name, worker)}`).join("\n"),
    );
  }
}

/** Adds a finding when the project auto-confirms. Returns why the setting could not be read, if it could not. */
async function readHostedAuth() {
  const label = `Hosted email confirmation for "${env}"`;
  // A prefix match, so `--hosted-auth=true` cannot be mistaken for not asking.
  if (!argv.some((arg) => arg.startsWith("--hosted-auth"))) {
    console.log(`${label}: NOT checked, no --hosted-auth given.`);
    return undefined;
  }
  const auth = await checkHostedAuth({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_ANON_KEY, fetchImpl: fetch });
  if (!auth.checked) return auth.reason;
  if (auth.autoConfirms) {
    result.ok = false;
    result.findings.push({
      rule: "hosted-auth-autoconfirm",
      env,
      detail: 'the Supabase project confirms email addresses without mailing them; turn on "Confirm email" (#624)',
    });
  } else {
    console.log(`${label}: required.`);
  }
  return undefined;
}

let unread;
if (!result.findings.some((f) => f.rule === "unknown-environment")) {
  reportProviderSecrets();
  unread = await readHostedAuth();
}
if (unread) console.error(`Release preflight could not run: hosted email confirmation cannot be read: ${unread}.`);

// `process.exitCode`, not `process.exit()`: exiting while a fetch socket closes can crash Node on Windows.
if (result.ok && unread) {
  process.exitCode = 2;
} else if (result.ok) {
  console.log(`Release preflight passed for "${env}" (${worker}).`);
} else if (result.findings.every((f) => f.rule === "unknown-environment")) {
  // Nothing in the config matches the requested environment: that is a mis-set job, not a leak, and the
  // log should not read as if a staging value had been found in production.
  console.error(
    `Release preflight could not run: ${result.findings[0].detail}. ` +
      "Pass --env with one of the environments the config declares.",
  );
  process.exitCode = 2;
} else {
  console.error(
    `Release preflight refused "${env}" (${worker}, ${result.findings.length} finding(s)); no deploy step runs:\n` +
      result.findings.map((f) => `- ${f.rule}: ${f.detail}`).join("\n"),
  );
  process.exitCode = 1;
}
