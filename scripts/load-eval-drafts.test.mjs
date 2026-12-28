// T-315: tests for the eval draft loader. Nothing here opens a socket: `fetchImpl` is a small fake of the staging
// API that keeps the stored cases, so "nothing was written" is checked on state.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { planDraft, readCommitted, run } from "./load-eval-drafts.mjs";

const REF = "synthstagingrefaaaaa";
const PINNED = createHash("sha256").update(REF).digest("hex");
const ORG = "11111111-1111-4111-8111-111111111111";
const EMAIL = "loader@example.test";
const PASSWORD = "synthetic-password-value";
const TOKEN = "synthetic.access.token";
const ENV = {
  SUPABASE_STAGING_PROJECT_REF: REF,
  SUPABASE_ANON_KEY: "synthetic-publishable-key",
  EVAL_LOADER_EMAIL: EMAIL,
  EVAL_LOADER_PASSWORD: PASSWORD,
};
const { drafts, documents } = readCommitted();
const versionId = (n) => `71000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** Every synthetic document, published once. */
const PUBLISHED = new Map([...documents.values()].map((hash, index) => [hash, [versionId(index + 1)]]));

const answer = (status, body) => new Response(JSON.stringify(body), { status });

function fakeStaging({ published = PUBLISHED, stored = new Map(), signIn = answer(200, { access_token: TOKEN }), lookup, create, logout = 204 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { origin, pathname } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ origin, path: pathname, headers: init.headers, body });
    if (pathname === "/auth/v1/token") return signIn.clone();
    if (pathname === "/auth/v1/logout") return new Response(null, { status: logout });
    if (pathname === "/rest/v1/rpc/find_published_versions_by_hash_v1") {
      return lookup ?? answer(200, body.p_content_hashes.flatMap((hash) => (published.get(hash) ?? []).map((id) => ({ content_hash: hash, source_version_id: id }))));
    }
    if (pathname !== "/rest/v1/rpc/create_eval_case_draft_v1") throw new Error(`unexpected call: ${pathname}`);
    const special = create?.(body.p_body);
    if (special) return special;
    if (stored.has(body.p_body.case_key)) return answer(409, { code: "23505", message: "eval case key is already used" });
    stored.set(body.p_body.case_key, body.p_body);
    return answer(200, versionId(900 + stored.size));
  };
  return { stored, calls, fetchImpl };
}

async function load(staging, { argv = ["--organisation", ORG, "--apply"], env = ENV, pinnedRefHash = PINNED } = {}) {
  const lines = [];
  const code = await run({ argv, env, pinnedRefHash, fetchImpl: staging.fetchImpl, log: (line) => lines.push(line) });
  return { code, printed: lines.join("\n") };
}

describe("a load with every synthetic document published", () => {
  it("stores every draft that a lead can review, and names the ones it leaves out", async () => {
    const staging = fakeStaging();
    const { code, printed } = await load(staging);
    expect(code).toBe(0);
    const skipped = [...printed.matchAll(/^skipped (\S+):/gm)].map((match) => match[1]);
    expect(staging.stored.size + skipped.length).toBe(drafts.length);
    // ADR-0018 section 6: these three must be written again before anybody can approve them.
    expect([...printed.matchAll(/^skipped (\S+): its answer needs/gm)].map((match) => match[1])).toEqual(["UAV-E013", "UAV-E022", "GPR-E012"]);
    expect(printed).toContain(`loaded ${staging.stored.size}, already there and left as they are 0.`);
    expect(printed).not.toContain("warning");
  });

  it("stores no confidential case without a version id, because nobody could read it (ADR-0016)", async () => {
    const staging = fakeStaging();
    await load(staging);
    const confidential = [...staging.stored.values()].filter((row) => !["public", "internal"].includes(row.data_class));
    expect(confidential.length).toBeGreaterThan(20);
    for (const row of confidential) expect(row.payload.expectedSource, row.case_key).toMatch(/sourceVersionId:71000000-/);
  });

  it("adds each document's version id after the text the draft already had, and changes nothing else", async () => {
    const staging = fakeStaging();
    await load(staging);
    const draft = drafts.find((item) => item.caseId === "UAV-E001");
    const id = PUBLISHED.get(documents.get("SYNTH-UAV-MAN-A17"))[0];
    expect(staging.stored.get("UAV-E001")).toEqual({
      case_key: "UAV-E001",
      expert_key: "uav-expert",
      origin: "agent_drafted",
      case_type: "answerable",
      question: draft.question,
      data_class: "internal",
      drafted_by: draft.draftedBy,
      drafted_on: draft.draftedOn,
      payload: { ...draft, expectedSource: `${draft.expectedSource}; SYNTH-UAV-MAN-A17 sourceVersionId:${id}` },
    });
  });

  it("changes nothing when it runs again", async () => {
    const staging = fakeStaging();
    await load(staging);
    const before = structuredClone([...staging.stored]);
    const { code, printed } = await load(staging);
    expect(code).toBe(0);
    expect([...staging.stored]).toEqual(before);
    expect(printed).toContain(`loaded 0, already there and left as they are ${before.length}.`);
  });

  it("sends everything to the pinned project as the person, in the workspace they named, and signs out", async () => {
    const staging = fakeStaging();
    await load(staging);
    expect(new Set(staging.calls.map((call) => call.origin))).toEqual(new Set([`https://${REF}.supabase.co`]));
    expect(staging.calls[0].body).toEqual({ email: EMAIL, password: PASSWORD });
    const rpcs = staging.calls.filter((call) => call.path.includes("/rpc/"));
    expect(rpcs.every((call) => call.headers.authorization === `Bearer ${TOKEN}` && call.body.p_organisation_id === ORG)).toBe(true);
    expect(staging.calls.at(-1)).toMatchObject({ path: "/auth/v1/logout", headers: { authorization: `Bearer ${TOKEN}` } });
  });
});

describe("a dry run", () => {
  it("looks the documents up, says what it would load, and stores nothing", async () => {
    const staging = fakeStaging();
    const { code, printed } = await load(staging, { argv: ["--organisation", ORG] });
    expect(code).toBe(0);
    expect(staging.stored.size).toBe(0);
    expect(staging.calls.map((call) => call.path)).toEqual(["/auth/v1/token", "/rest/v1/rpc/find_published_versions_by_hash_v1", "/auth/v1/logout"]);
    expect(printed).toMatch(/^\d+ of 114 drafts can be loaded\.$/m);
    expect(printed).toContain("DRY RUN");
  });
});

describe("planDraft", () => {
  const base = drafts.find((item) => item.caseId === "UAV-E001");
  const docs = new Map([["SYNTH-A-1", "a"], ["SYNTH-B-2", "b"]]);
  const plan = (changes, versions = { a: [versionId(1)], b: [versionId(2)] }) => planDraft({ ...base, ...changes }, docs, new Map(Object.entries(versions)));

  it("fills in every document a case names, once each", () => {
    expect(plan({ expectedSource: "SYNTH-A-1 page:1; SYNTH-B-2 page:2, see SYNTH-A-1 page:3" }).load.expectedSource).toBe(
      `SYNTH-A-1 page:1; SYNTH-B-2 page:2, see SYNTH-A-1 page:3; SYNTH-A-1 sourceVersionId:${versionId(1)}; SYNTH-B-2 sourceVersionId:${versionId(2)}`,
    );
  });

  it("waits while one of its documents is not published, and says which", () => {
    expect(plan({ expectedSource: "SYNTH-A-1 page:1; SYNTH-B-2 page:2" }, { a: [versionId(1)] })).toEqual({ skip: "not published here, or you may not read it: SYNTH-B-2" });
  });

  it("does not choose between two collections that hold the same file", () => {
    expect(plan({ expectedSource: "SYNTH-A-1 page:1" }, { a: [versionId(1), versionId(2)] }).skip).toMatch(/more than one collection: SYNTH-A-1/);
  });

  it("loads a refusal that names a document nobody wrote, if it is not confidential", () => {
    const refusal = { caseType: "must_refuse", expectedAnswerStatus: "refused", expectedRefusalKey: "no_evidence", citationRequired: false, expectedSource: "none: SYNTH-Z-9 is absent" };
    expect(plan(refusal).load.expectedSource).toBe("none: SYNTH-Z-9 is absent");
    for (const dataClass of ["client_confidential", "restricted"]) expect(plan({ ...refusal, dataClass }).skip).toMatch(/nobody could review it/);
  });

  it("does not load a question whose answer needs a document nobody wrote", () => {
    expect(plan({ expectedSource: "SYNTH-A-1 page:1; SYNTH-Z-9 page:1" }).skip).toMatch(/never written: SYNTH-Z-9/);
  });
});

describe("what stops it", () => {
  it.each([
    ["no pinned project", { pinnedRefHash: null }, /STAGING_PROJECT_REF_SHA256 is not set/],
    ["another project", { env: { ...ENV, SUPABASE_STAGING_PROJECT_REF: "synthproductionrefbb" } }, /not the staging project pinned/],
    ["CI", { env: { ...ENV, CI: "true" } }, /never CI/],
    ["a privileged key", { env: { ...ENV, SUPABASE_ANON_KEY: "sb_" + "secret_synthetic" } }, /publishable key/],
    ["no key", { env: { ...ENV, SUPABASE_ANON_KEY: " " } }, /publishable key/],
    ["no password", { env: { ...ENV, EVAL_LOADER_PASSWORD: "" } }, /must be set/],
    ["no workspace", { argv: ["--apply"] }, /--organisation/],
    ["a workspace that is not an id", { argv: ["--organisation", "company1", "--apply"] }, /--organisation/],
    ["an unknown argument", { argv: ["--organisation", ORG, "--force"] }, /--organisation/],
  ])("%s: nothing is sent", async (_name, options, message) => {
    const staging = fakeStaging();
    const { code, printed } = await load(staging, options);
    expect(code).toBe(2);
    expect(printed).toMatch(message);
    expect(staging.calls).toEqual([]);
  });

  it("a refused sign-in stops before anything else", async () => {
    const staging = fakeStaging({ signIn: answer(400, { msg: `Invalid login for ${EMAIL}` }) });
    const { code, printed } = await load(staging);
    expect(code).toBe(1);
    expect(printed).toBe("error: the sign-in was refused (400).");
    expect(staging.calls).toHaveLength(1);
  });

  it.each([
    ["a member who may not draft cases", answer(403, { code: "42501", message: "private detail" }), /\(42501\)/],
    ["a version that is not an id", answer(200, [{ content_hash: [...documents.values()][0], source_version_id: "x" }]), /does not know/],
    ["a hash it did not ask for", answer(200, [{ content_hash: "0".repeat(64), source_version_id: versionId(1) }]), /does not know/],
  ])("%s: nothing is stored, and the session ends", async (_name, lookup, message) => {
    const staging = fakeStaging({ lookup });
    const { code, printed } = await load(staging);
    expect(code).toBe(1);
    expect(printed).toMatch(message);
    expect(printed).not.toContain("private detail");
    expect(staging.stored.size).toBe(0);
    expect(staging.calls.at(-1).path).toBe("/auth/v1/logout");
  });

  it("a failure half-way stops, is reported as one, and a second run finishes", async () => {
    let broken = true;
    const staging = fakeStaging({ create: (row) => (broken && row.case_key === "UAV-E003" ? answer(500, { message: "private detail" }) : undefined) });
    const first = await load(staging);
    expect(first.code).toBe(1);
    expect([...staging.stored.keys()]).toEqual(["UAV-E001", "UAV-E002"]);
    expect(first.printed).toContain("loaded 2, already there 0.");
    expect(first.printed).toContain("UAV-E003 could not be stored (backend_failure)");
    broken = false;
    const second = await load(staging);
    expect(second.code).toBe(0);
    expect(second.printed).toMatch(/already there and left as they are 2\.$/m);
  });

  it("says so when the sign-out is not confirmed, and keeps the result", async () => {
    const { code, printed } = await load(fakeStaging({ logout: 500 }));
    expect(code).toBe(0);
    expect(printed).toContain("warning: the sign-out was not confirmed");
  });
});

it("never prints the password, the address, the token, the key or the project's ref", async () => {
  for (const options of [{}, { signIn: answer(400, {}) }, { lookup: answer(500, {}) }, { create: () => answer(500, {}) }]) {
    const { printed } = await load(fakeStaging(options));
    for (const secret of [PASSWORD, EMAIL, TOKEN, ENV.SUPABASE_ANON_KEY, REF]) expect(printed).not.toContain(secret);
  }
});
