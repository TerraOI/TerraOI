// T-315: tests for the upload of the synthetic eval documents. Nothing here opens a socket: `fetchImpl` is a small
// fake of the staging API that keeps the stored files and versions, so the checks are made on state.
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { matchCollections, readDocuments, run } from "./upload-eval-documents.mjs";

const REF = "synthstagingrefaaaaa";
const PINNED = createHash("sha256").update(REF).digest("hex");
const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const TOKEN = "synthetic.access.token";
const PASSWORD = "synthetic-password-value";
const ENV = {
  SUPABASE_STAGING_PROJECT_REF: REF,
  SUPABASE_ANON_KEY: "synthetic-publishable-key",
  EVAL_LOADER_EMAIL: "loader@example.test",
  EVAL_LOADER_PASSWORD: PASSWORD,
};
const documents = readDocuments();
const uuid = (kind, n) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COLLECTIONS = [...new Map(documents.map((d) => [d.collection, d])).values()].map((d, index) => ({
  id: uuid(5, index + 1),
  name: d.collection,
  data_class: d.dataClass,
  project_name: d.project,
}));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const answer = (status, body) => new Response(JSON.stringify(body), { status });

function fakeStaging({ collections = COLLECTIONS, put, begin } = {}) {
  const calls = [];
  const sessions = new Map();
  const objects = new Map();
  const versions = new Map();
  const rpc = {
    list_upload_collections_v1: () => answer(200, collections),
    begin_upload_session_v1: (body) => {
      if (begin) return begin(sessions.size);
      const id = uuid(3, sessions.size + 1);
      const row = { o_session_id: id, o_object_ref: `knowledge/${ORG}/uploads/${id}/object`, o_max_size_bytes: 20971520, o_expires_at: new Date(Date.now() + 60_000).toISOString(), o_state: "awaiting_upload", o_reused: false };
      sessions.set(id, { ...row, collection: body.p_collection_id, key: body.p_idempotency_key, filename: body.p_filename });
      return answer(200, [row]);
    },
    find_upload_session_v1: (body) => {
      const s = sessions.get(body.p_upload_session_id);
      return answer(200, [{
        o_session_id: s.o_session_id, o_organisation_id: ORG, o_collection_id: s.collection, o_created_by: USER, o_idempotency_key: s.key,
        o_object_ref: s.o_object_ref, o_max_size_bytes: s.o_max_size_bytes, o_state: s.o_state, o_reason_code: null, o_expires_at: s.o_expires_at,
        o_created_at: new Date().toISOString(), o_source_id: null, o_source_version_id: null,
      }]);
    },
    register_source_version_v1: (body) => {
      const s = sessions.get(body.p_upload_session_id);
      const key = `${s.collection} ${body.p_content_hash}`;
      const already = versions.has(key);
      if (!already) versions.set(key, { id: uuid(7, versions.size + 1), source: uuid(6, versions.size + 1), filename: s.filename, media: body.p_media_type });
      const { id, source } = versions.get(key);
      return answer(200, [{ o_source_id: source, o_source_version_id: id, o_state: "received", o_already_uploaded: already }]);
    },
    record_upload_outcome_v1: () => answer(200, null),
  };
  const fetchImpl = async (url, init) => {
    const { origin, pathname } = new URL(url);
    calls.push({ origin, method: init.method, path: pathname, headers: init.headers });
    if (pathname === "/auth/v1/token") return answer(200, { access_token: TOKEN, user: { id: USER } });
    if (pathname === "/auth/v1/logout") return new Response(null, { status: 204 });
    if (pathname.startsWith("/rest/v1/rpc/")) return rpc[pathname.split("/").at(-1)](JSON.parse(init.body));
    const ref = pathname.slice(pathname.indexOf("/knowledge/") + "/knowledge/".length);
    if (init.method === "POST") return answer(200, { url: `/object/upload/sign/knowledge/${ref}?token=synthetic` });
    if (init.method === "PUT") {
      if (put) return put(ref, objects, init.body);
      objects.set(ref, init.body);
      return answer(200, {});
    }
    if (init.method === "DELETE") return answer(objects.delete(ref) ? 200 : 404, {});
    return objects.has(ref) ? new Response(objects.get(ref)) : answer(404, {});
  };
  return { calls, objects, versions, fetchImpl };
}

async function upload(staging, { argv = ["--organisation", ORG, "--apply"], env = ENV, pinnedRefHash = PINNED, dir } = {}) {
  const lines = [];
  const code = await run({ argv, env, pinnedRefHash, dir, fetchImpl: staging.fetchImpl, log: (line) => lines.push(line) });
  return { code, printed: lines.join("\n") };
}

describe("an upload", () => {
  it("adds every document of both manifests, each to the collection with its own class and project", async () => {
    const staging = fakeStaging();
    const { code, printed } = await upload(staging);
    expect(code).toBe(0);
    expect(printed).toContain(`uploaded ${documents.length}, already there 0, of ${documents.length}.`);
    const byId = new Map(COLLECTIONS.map((c) => [c.id, c]));
    const stored = [...staging.versions].map(([key, v]) => {
      const [collection, hash] = key.split(" ");
      return [hash, v.filename, v.media, byId.get(collection).data_class, byId.get(collection).project_name];
    });
    const expected = ["uav-expert", "gpr-expert"].flatMap((expert) =>
      JSON.parse(readFileSync(`evals/${expert}/documents/manifest.json`, "utf8")).documents.map((d) => [d.sha256, d.fileName, d.mediaType, d.dataClass, d.project]));
    expect(stored).toEqual(expected);
    expect([...staging.objects.values()].map(sha256)).toEqual(expected.map(([hash]) => hash));
  });

  it("adds nothing when it runs again, and leaves no second file behind", async () => {
    const staging = fakeStaging();
    await upload(staging);
    const before = [...staging.objects.keys()];
    const { code, printed } = await upload(staging);
    expect(code).toBe(0);
    expect(printed).toContain(`uploaded 0, already there ${documents.length}, of ${documents.length}.`);
    expect(staging.versions.size).toBe(documents.length);
    expect([...staging.objects.keys()]).toEqual(before);
  });

  it("sends everything to the pinned project as the person, prints no secret, and signs out", async () => {
    const staging = fakeStaging();
    const { printed } = await upload(staging);
    expect(new Set(staging.calls.map((call) => call.origin))).toEqual(new Set([`https://${REF}.supabase.co`]));
    const signedIn = staging.calls.slice(1).filter((call) => call.method !== "PUT");
    expect(signedIn.every((call) => call.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(staging.calls.at(-1).path).toBe("/auth/v1/logout");
    for (const secret of [TOKEN, PASSWORD, REF, ENV.EVAL_LOADER_EMAIL]) expect(printed).not.toContain(secret);
  });

  it("stops at a file that did not arrive, says which, and finishes on the next run", async () => {
    let sent = 0;
    const broken = fakeStaging({ put: (ref, objects, body) => {
      sent += 1;
      if (sent === 3) throw new Error("socket closed");
      objects.set(ref, body);
      return answer(200, {});
    } });
    const { code, printed } = await upload(broken);
    expect(code).toBe(1);
    expect(printed).toContain(`error: ${documents[2].id} was refused (object_missing).`);
    expect(printed).toContain(`uploaded 2, already there 0, of ${documents.length}.`);
    expect(broken.calls.at(-1).path).toBe("/auth/v1/logout");

    const next = await upload(broken);
    expect(next.code).toBe(0);
    expect(next.printed).toContain(`uploaded ${documents.length - 2}, already there 2, of ${documents.length}.`);
  });

  it("registers nothing when the stored bytes are not the reviewed ones", async () => {
    const staging = fakeStaging({ put: (ref, objects) => {
      objects.set(ref, new TextEncoder().encode("%PDF-1.4 something else"));
      return answer(200, {});
    } });
    const { code, printed } = await upload(staging);
    expect(code).toBe(1);
    expect(printed).toContain("(hash_mismatch)");
    expect(staging.versions.size).toBe(0);
    expect(staging.objects.size).toBe(0);
  });

  it("stops when the database refuses the upload", async () => {
    const staging = fakeStaging({ begin: () => answer(403, { code: "42501", message: "secret detail" }) });
    const { code, printed } = await upload(staging);
    expect(code).toBe(1);
    expect(printed).toContain("(not_publishable)");
    expect(printed).not.toContain("secret detail");
  });
});

describe("what stops it before anything is uploaded", () => {
  const uploads = (staging) => staging.calls.filter((call) => /begin_upload|storage/.test(call.path));

  it("a dry run lists each document with its collection, and uploads nothing", async () => {
    const staging = fakeStaging();
    const { code, printed } = await upload(staging, { argv: ["--organisation", ORG] });
    expect(code).toBe(0);
    expect(uploads(staging)).toEqual([]);
    for (const d of documents) expect(printed).toContain(`${d.id} -> ${d.collection}`);
    expect(printed).toContain("DRY RUN");
    // The collection list does not return the service, so the person who runs it has to look.
    expect(printed).toContain("cannot check three things");
    for (const d of documents) expect(printed).toContain(`"${d.collection}" must have the service ${d.service}`);
    expect(printed).toContain("registered as synthetic");
    expect(printed).toContain("visible only to their members");
  });

  it("one missing collection stops all of them, and the message says how to create it", async () => {
    const staging = fakeStaging({ collections: COLLECTIONS.filter((c) => c.name !== "Synthetic GPR client_confidential synth-site-02") });
    const { code, printed } = await upload(staging);
    expect(code).toBe(1);
    expect(printed).toContain('"Synthetic GPR client_confidential synth-site-02" does not exist, or you may not upload there. It needs: service gpr, class client_confidential, project named synth-site-02');
    expect(uploads(staging)).toEqual([]);
  });

  it.each([
    ["a wider class", { data_class: "public" }],
    ["no project", { project_name: null }],
    ["another project", { project_name: "synth-site-07" }],
  ])("a confidential collection with %s is refused", async (_, change) => {
    const staging = fakeStaging({ collections: COLLECTIONS.map((c) => (c.name === "Synthetic UAV client_confidential synth-site-02" ? { ...c, ...change } : c)) });
    const { code, printed } = await upload(staging);
    expect(code).toBe(1);
    expect(printed).toContain('"Synthetic UAV client_confidential synth-site-02" has another class or project');
    expect(uploads(staging)).toEqual([]);
  });

  it("two collections with one name are refused", () => {
    const rows = COLLECTIONS.map((c) => ({ id: c.id, name: c.name, dataClass: c.data_class, projectName: c.project_name }));
    const { problems } = matchCollections(documents, [...rows, { ...rows[0], id: uuid(5, 99) }]);
    expect(problems).toEqual([`"${rows[0].name}" is the name of 2 collections`]);
  });

  it.each([
    ["CI", { env: { ...ENV, CI: "true" } }],
    ["another project", { pinnedRefHash: "0".repeat(64) }],
    ["a project that is not pinned yet", { pinnedRefHash: null }],
    ["a missing password", { env: { ...ENV, EVAL_LOADER_PASSWORD: "" } }],
    ["an unknown argument", { argv: ["--organisation", ORG, "--force"] }],
  ])("%s sends nothing at all", async (_, options) => {
    const staging = fakeStaging();
    const { code, printed } = await upload(staging, options);
    expect(code).toBe(2);
    expect(printed).toContain("Nothing was sent.");
    expect(staging.calls).toEqual([]);
  });

  it("a source that was edited without its manifest sends nothing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "eval-documents-"));
    for (const expert of ["uav-expert", "gpr-expert"]) cpSync(`evals/${expert}/documents`, path.join(dir, expert, "documents"), { recursive: true });
    const file = path.join(dir, "gpr-expert", "documents", "SYNTH-GPR-MAN-G40.md");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nOne more line.\n`);
    const staging = fakeStaging();
    const { code, printed } = await upload(staging, { dir });
    expect(code).toBe(2);
    expect(printed).toContain("the documents of gpr-expert do not match their manifest.json");
    expect(staging.calls).toEqual([]);
  });
});
