#!/usr/bin/env node
// T-315 (ADR-0018 section 6, point 3): puts the drafts under evals/*/drafts/ into eval_cases on STAGING, so that a
// lead has cases to review.
//
// A person runs it and signs in as themselves with their own password. The database decides what they may do, and
// records them as the author, so they cannot approve what they load. It holds no privileged key.
//
// A draft names its document only by a SYNTH-* label. The manifests pin each document's SHA-256, and the database is
// asked which published version holds that file. Its id goes into expectedSource, because a confidential case that
// names no version is withheld from everyone (ADR-0016).
//
// Running it again is safe: a case whose key exists is left as it is. A case whose document is not loaded yet is
// not loaded either, because nothing can add the version id later.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { requireAppModule } from "./app-modules.mjs";
import { STAGING_PROJECT_REF_SHA256, checkStagingRef } from "./publish-staging-trial.mjs";

const { EvalCase } = requireAppModule("contracts/eval-case.ts");
const { createEvalCaseDraft } = requireAppModule("platform/evals/create-eval-case-draft.ts");
const { withTenantRpc } = requireAppModule("platform/tenancy/tenant-rpc.ts");
const { isPrivilegedKey } = requireAppModule("platform/tenancy/publishable-key.ts");

const EVALS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "evals");
const EXPERTS = ["uav-expert", "gpr-expert"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABEL = /SYNTH-[A-Z0-9-]*[A-Z0-9]/g;
const TIMEOUT_MS = 10_000;

const USAGE = [
  "usage: node scripts/load-eval-drafts.mjs --organisation <workspace id> [--apply]",
  "",
  "staging only. Without --apply it signs in, looks up the documents and prints what it would load.",
  "You sign in as yourself, and you need the right to draft eval cases. You cannot approve a case you load.",
  "reads, and never prints:",
  "  SUPABASE_STAGING_PROJECT_REF   the staging project's ref",
  "  SUPABASE_ANON_KEY              its publishable key",
  "  EVAL_LOADER_EMAIL              your sign-in address on staging",
  "  EVAL_LOADER_PASSWORD           your password there",
].join("\n");

/** Every committed draft, and the SHA-256 of every synthetic document by label. */
export function readCommitted(dir = EVALS_DIR) {
  const drafts = [];
  const documents = new Map();
  for (const expert of EXPERTS) {
    const folder = path.join(dir, expert, "drafts");
    for (const name of readdirSync(folder).filter((file) => file.endsWith(".json")).sort()) {
      const parsed = EvalCase.safeParse(JSON.parse(readFileSync(path.join(folder, name), "utf8")));
      if (!parsed.success || parsed.data.status !== "drafted" || parsed.data.expertKey !== expert) {
        throw new Error(`evals/${expert}/drafts/${name} is not a valid draft of ${expert}`);
      }
      drafts.push(parsed.data);
    }
    const manifest = JSON.parse(readFileSync(path.join(dir, expert, "documents", "manifest.json"), "utf8"));
    for (const { id, sha256 } of manifest.documents) documents.set(id, sha256);
  }
  return { drafts, documents };
}

/**
 * What happens to one draft: `{ load }` with its version ids filled in, or `{ skip }` with the reason.
 * @param {Map<string, string>} documents label to SHA-256, for every document that was written
 * @param {Map<string, string[]>} versions SHA-256 to the published versions the caller may read
 */
export function planDraft(draft, documents, versions) {
  const labels = [...new Set(draft.expectedSource.match(LABEL) ?? [])];
  const written = labels.filter((label) => documents.has(label));
  const found = written.map((label) => ({ label, ids: versions.get(documents.get(label)) ?? [] }));

  const absent = found.filter(({ ids }) => ids.length === 0).map(({ label }) => label);
  if (absent.length > 0) return { skip: `not published here, or you may not read it: ${absent.join(", ")}` };
  const several = found.filter(({ ids }) => ids.length > 1).map(({ label }) => label);
  if (several.length > 0) return { skip: `published in more than one collection: ${several.join(", ")}` };
  // A refusal may name a document that does not exist on purpose. A question with an answer may not.
  if (draft.caseType === "answerable" && written.length < labels.length) {
    const unwritten = labels.filter((label) => !documents.has(label));
    return { skip: `its answer needs a document that was never written: ${unwritten.join(", ")}` };
  }
  if (!["public", "internal"].includes(draft.dataClass) && found.length === 0) {
    return { skip: `${draft.dataClass}, and it names no loaded document, so nobody could review it (ADR-0016)` };
  }
  const ids = found.map(({ label, ids: [id] }) => `; ${label} sourceVersionId:${id}`).join("");
  return { load: EvalCase.parse({ ...draft, expectedSource: draft.expectedSource + ids }) };
}

class Refusal extends Error {}

async function signIn({ root, key, email, password, fetchImpl }) {
  let response;
  let body;
  try {
    response = await fetchImpl(`${root}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await response.json();
  } catch {
    throw new Refusal("the sign-in service could not be reached");
  }
  // Its own message can repeat the address, so only the status is shown.
  if (!response.ok || typeof body?.access_token !== "string") throw new Refusal(`the sign-in was refused (${response.status})`);
  return body.access_token;
}

async function findVersions(session, hashes) {
  const outcome = await withTenantRpc(session.context, "find_published_versions_by_hash_v1", { p_content_hashes: hashes }, session.token, session.rpc);
  if (!outcome.ok) throw new Refusal(`the documents could not be looked up (${outcome.sqlstate ?? outcome.reason})`);
  if (!Array.isArray(outcome.data) || !outcome.data.every((row) => hashes.includes(row?.content_hash) && UUID.test(row.source_version_id))) {
    throw new Refusal("the document lookup gave an answer this script does not know");
  }
  const versions = new Map();
  for (const row of outcome.data) versions.set(row.content_hash, [...(versions.get(row.content_hash) ?? []), row.source_version_id]);
  return versions;
}

const toRow = (draft) => ({
  caseKey: draft.caseId,
  expertKey: draft.expertKey,
  origin: draft.origin,
  caseType: draft.caseType,
  question: draft.question,
  dataClass: draft.dataClass,
  draftedBy: draft.draftedBy,
  draftedOn: draft.draftedOn,
  payload: draft,
});

/** Stops at the first failure: the next case would meet the same one, and a second run carries on from there. */
async function storeDrafts(session, drafts, log) {
  let stored = 0;
  let kept = 0;
  for (const draft of drafts) {
    const outcome = await createEvalCaseDraft(session.context, session.token, toRow(draft), session.rpc);
    if (outcome.ok) stored += 1;
    else if (outcome.reason === "key_taken") kept += 1;
    else {
      log(`loaded ${stored}, already there ${kept}.`);
      throw new Refusal(`${draft.caseId} could not be stored (${outcome.reason}). It is safe to run this again`);
    }
  }
  log(`loaded ${stored}, already there and left as they are ${kept}.`);
}

/** Ends this one session. A failure changes nothing that was loaded, and the token expires by itself. */
async function signOut({ root, key, token, fetchImpl, log }) {
  try {
    const response = await fetchImpl(`${root}/auth/v1/logout?scope=local`, {
      method: "POST",
      headers: { apikey: key, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return;
  } catch {
    // Reported below.
  }
  log("warning: the sign-out was not confirmed. The session ends when its token expires.");
}

function parseArgs(argv) {
  const rest = argv.filter((arg) => arg !== "--apply");
  if (argv.length - rest.length > 1 || rest.length !== 2 || rest[0] !== "--organisation" || !UUID.test(rest[1])) return null;
  return { organisationId: rest[1], apply: rest.length !== argv.length };
}

export async function run({ argv, env, fetchImpl = fetch, log = console.log, dir = EVALS_DIR, pinnedRefHash = STAGING_PROJECT_REF_SHA256 }) {
  if (argv.length === 0 || argv.includes("--help")) {
    log(USAGE);
    return 0;
  }
  const refuse = (error) => {
    log(`error: ${error}. Nothing was sent.`);
    return 2;
  };
  if (env.CI) return refuse("a person loads the drafts, never CI");
  const request = parseArgs(argv);
  if (!request) return refuse("give --organisation with one workspace id, and optionally --apply");
  const staging = checkStagingRef(env, pinnedRefHash);
  if (!staging.ok) return refuse(staging.error);
  const key = (env.SUPABASE_ANON_KEY ?? "").trim();
  if (key === "" || isPrivilegedKey(key)) return refuse("SUPABASE_ANON_KEY must hold the publishable key, and no other");
  const email = (env.EVAL_LOADER_EMAIL ?? "").trim();
  const password = env.EVAL_LOADER_PASSWORD ?? "";
  if (email === "" || password === "") return refuse("EVAL_LOADER_EMAIL and EVAL_LOADER_PASSWORD must be set");
  let committed;
  try {
    committed = readCommitted(dir);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "the drafts could not be read");
  }

  const root = `https://${staging.ref}.supabase.co`;
  let token;
  try {
    token = await signIn({ root, key, email, password, fetchImpl });
    const session = {
      token,
      // The argument only selects a workspace; the database checks the membership (#163).
      context: { organisationId: request.organisationId },
      rpc: { postgrestBaseUrl: `${root}/rest/v1`, publishableKey: key, fetchImpl },
    };
    const versions = await findVersions(session, [...new Set(committed.documents.values())]);
    const plans = committed.drafts.map((draft) => ({ id: draft.caseId, ...planDraft(draft, committed.documents, versions) }));
    const ready = plans.flatMap((plan) => (plan.load ? [plan.load] : []));
    for (const { id, skip } of plans) if (skip) log(`skipped ${id}: ${skip}`);
    log(`${ready.length} of ${plans.length} drafts can be loaded.`);
    if (request.apply) await storeDrafts(session, ready, log);
    else log("DRY RUN, nothing was changed. Add --apply to load them.");
    return 0;
  } catch (error) {
    // Anything else could carry a request, and with it the token.
    log(`error: ${error instanceof Refusal ? error.message : "the load failed unexpectedly. It is safe to run this again"}.`);
    return 1;
  } finally {
    if (token) await signOut({ root, key, token, fetchImpl, log });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env });
}
