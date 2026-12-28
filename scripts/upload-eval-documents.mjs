#!/usr/bin/env node
// T-315 (LOADING.md section 3a): uploads the synthetic documents under evals/*/documents/ to STAGING, so that the
// eval drafts have something to name.
//
// A person runs it and signs in as themselves with their own password. It holds no privileged key. Each file goes
// through the handlers of the upload page: the database decides whether this person may upload there, the stored
// bytes are read back and checked, and the document waits for a reviewer. Nothing is approved or published here.
//
// The collections must exist first, with the names this script expects. It creates none, because who may read a
// document is decided by its collection, and that is an administrator's choice.
//
// Running it again is safe: a file that its collection already holds is not added twice.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { requireAppModule } from "./app-modules.mjs";
import { STAGING_PROJECT_REF_SHA256 } from "./publish-staging-trial.mjs";
import { Refusal, SESSION_USAGE, readRequest, withSession } from "./staging-session.mjs";

const { loadDocuments, manifestJson } = requireAppModule("../evals/document-build.ts");
const { listUploadCollections } = requireAppModule("platform/knowledge/document-lists.ts");
const { createSignedUploadUrl, createSupabaseObjectStore } = requireAppModule("platform/knowledge/object-store-supabase.ts");
const { handleCompleteUpload, handleCreateUpload } = requireAppModule("platform/knowledge/upload-session.ts");
const { createPostgresUploadStore } = requireAppModule("platform/knowledge/upload-store.ts");

const EVALS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "evals");
const EXPERTS = [
  { folder: "uav-expert", label: "UAV", service: "uav-compliance" },
  { folder: "gpr-expert", label: "GPR", service: "gpr" },
];
/** The handlers check that a request comes from its own origin. No request is sent to this one. */
const ORIGIN = "https://upload-eval-documents.invalid";
const SEND_TIMEOUT_MS = 60_000;

const USAGE = [
  "usage: node scripts/upload-eval-documents.mjs --organisation <workspace id> [--apply]",
  "",
  "staging only. Without --apply it signs in, checks the collections and prints what it would upload.",
  "You sign in as yourself, and you need the right to upload into every collection it names.",
  ...SESSION_USAGE,
].join("\n");

/** Every document, built again from its reviewed source, with the collection it belongs in. */
export function readDocuments(dir = EVALS_DIR) {
  return EXPERTS.flatMap(({ folder, label, service }) => {
    const documents = loadDocuments(path.join(dir, folder, "documents"));
    const manifest = readFileSync(path.join(dir, folder, "documents", "manifest.json"), "utf8").replace(/\r\n/g, "\n");
    // The manifest is what was reviewed, and what the drafts are bound by.
    if (manifestJson(documents) !== manifest) throw new Error(`the documents of ${folder} do not match their manifest.json`);
    const hashes = new Map(JSON.parse(manifest).documents.map((row) => [row.id, row.sha256]));
    return documents.map((document) => ({
      ...document,
      sha256: hashes.get(document.id),
      service,
      collection: ["Synthetic", label, document.dataClass, document.project].filter(Boolean).join(" "),
    }));
  });
}

/**
 * The collection id for each name, or what is wrong. A collection with the right name and another class or project
 * is refused, because it would show the document to the wrong people.
 */
export function matchCollections(documents, collections) {
  const ids = new Map();
  const problems = [];
  for (const { collection: name, dataClass, project, service } of new Map(documents.map((d) => [d.collection, d])).values()) {
    const found = collections.filter((collection) => collection.name === name);
    const wanted = `service ${service}, class ${dataClass}, ${project === null ? "no project" : `project named ${project}`}`;
    if (found.length === 0) problems.push(`"${name}" does not exist, or you may not upload there. It needs: ${wanted}`);
    else if (found.length > 1) problems.push(`"${name}" is the name of ${found.length} collections`);
    else if (found[0].dataClass !== dataClass || found[0].projectName !== project) problems.push(`"${name}" has another class or project. It needs: ${wanted}`);
    else ids.set(name, found[0].id);
  }
  return { ids, problems };
}

/** What the upload routes build for a signed-in member, with this person's token. */
function uploadDeps({ context, token, rpc, root, fetchImpl }) {
  const storage = { supabaseUrl: root, accessToken: token, fetchImpl };
  return {
    resolveContext: async () => ({ ok: true, context }),
    store: createPostgresUploadStore({ context, accessToken: token, rpc }),
    objects: createSupabaseObjectStore(storage),
    signUpload: async (objectRef) => (await createSignedUploadUrl({ ...storage, objectRef }))?.uploadUrl ?? null,
  };
}

async function uploadOne(deps, document, collectionId, fetchImpl) {
  const ask = async (handler, route, body) => {
    const headers = { "content-type": "application/json", origin: ORIGIN };
    const response = await handler(new Request(`${ORIGIN}/api/knowledge/uploads${route}`, { method: "POST", headers, body: JSON.stringify(body) }), deps);
    const answer = await response.json();
    if (!response.ok) throw new Refusal(`${document.id} was refused (${answer.error.code}). It is safe to run this again`);
    return answer;
  };
  // A new key each time: a session that expired half-way must not block the next run.
  const session = await ask(handleCreateUpload, "", { collectionId, filename: document.fileName, idempotencyKey: crypto.randomUUID() });
  // As on the upload page, a failure here is not read: the next step finds out whether the file arrived.
  await fetchImpl(session.uploadUrl, {
    method: "PUT",
    headers: { "content-type": document.mediaType },
    body: document.bytes,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  }).catch(() => undefined);
  return ask(handleCompleteUpload, `/${session.uploadId}/complete`, { sha256: document.sha256 });
}

/** Stops at the first failure: the next file would probably meet the same one, and a second run carries on from there. */
async function uploadAll(session, documents, ids, log) {
  const deps = uploadDeps(session);
  let added = 0;
  let kept = 0;
  try {
    for (const document of documents) {
      const { alreadyUploaded, state } = await uploadOne(deps, document, ids.get(document.collection), session.fetchImpl);
      if (alreadyUploaded) kept += 1;
      else added += 1;
      log(`${alreadyUploaded ? "already there" : "uploaded"} ${document.id}: ${state}`);
    }
  } finally {
    log(`uploaded ${added}, already there ${kept}, of ${documents.length}.`);
  }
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
  const request = readRequest({ argv, env, pinnedRefHash });
  if (request.error) return refuse(request.error);
  let documents;
  try {
    documents = readDocuments(dir);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "the documents could not be read");
  }

  return withSession(request, { fetchImpl, log }, async (session) => {
    const listed = await listUploadCollections({ context: session.context, accessToken: session.token }, session.rpc);
    if (!listed.ok) throw new Refusal(`the collections could not be listed (${listed.reason})`);
    const { ids, problems } = matchCollections(documents, listed.collections);
    for (const problem of problems) log(`collection ${problem}`);
    if (problems.length > 0) throw new Refusal("fix the collections above first. No document was uploaded");

    log("This script cannot check three things (evals/LOADING.md section 3a). Every hash must be registered as synthetic.");
    log("The synth-site projects must be visible only to their members, or everyone in the workspace can read the site documents.");
    log("Each collection must have the right service, or the expert does not find its documents:");
    for (const [name, service] of new Map(documents.map((d) => [d.collection, d.service]))) log(`"${name}" must have the service ${service}`);
    if (request.apply) await uploadAll(session, documents, ids, log);
    else {
      for (const { id, collection } of documents) log(`${id} -> ${collection}`);
      log(`DRY RUN, nothing was changed. Add --apply to upload these ${documents.length} documents.`);
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env });
}
