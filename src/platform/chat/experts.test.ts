import { describe, expect, it } from "vitest";

import { ExpertDefinition } from "@/contracts/expert-definition";

import {
  CLOSED_CATALOG,
  ORG_COMPANY1,
  ORG_COMPANY2,
  PROJECT_SITE_A,
  PROVISIONAL_EXPERTS,
  PROVISIONAL_PROMPT_BODY,
  PROVISIONAL_VERSION,
  USER_A2,
  catalogWith,
  configDbReturning,
  contextFor,
  provisionalCatalog,
  provisionalExpert,
  provisionalReleases,
  releaseRowFor,
} from "./chat-fixtures";
import type { ExpertCatalog } from "./deps";
import { ExpertCatalogUnavailable } from "./expert-catalog";
import { composePolicy, findExpert, instructionFor, resolveExpertAccess, type ExpertAccessInput } from "./experts";
import { ServiceKey } from "@/contracts/keys";

/**
 * Who may run which expert, and under what policy (plan §10.1, §9.4 F08). The durable registry is
 * T-102c's and T-113's; what is pinned here is the *decision*, which must not change when the source
 * of the grants does.
 */

const KEY = "gpr-field-officer";
const GRANT = { expertKey: KEY, serviceKey: ServiceKey.parse("uav-compliance") };
const PROVISIONAL = PROVISIONAL_EXPERTS[0];
if (PROVISIONAL === undefined) throw new Error("the provisional fixture should exist");

/** The access check over the scripted CONFIG_DB, with the release reader PR-3b merged. */
function check(overrides: Partial<ExpertAccessInput> & { catalog?: ExpertCatalog } = {}) {
  const db = provisionalReleases();
  const input: ExpertAccessInput = {
    context: contextFor(),
    expertKey: KEY,
    projectId: null,
    catalog: catalogWith(GRANT),
    loadRelease: db.loadRelease,
    ...overrides,
  };
  return { db, access: resolveExpertAccess(input) };
}

describe("the provisional definition", () => {
  it("validates against the merged expert contract, so the stand-in cannot drift", () => {
    for (const expert of PROVISIONAL_EXPERTS) {
      expect(() => ExpertDefinition.parse(expert)).not.toThrow();
    }
  });

  it("states all four ADR-0009 refusal templates, including insufficient_support (#151 / B8)", () => {
    const templates = PROVISIONAL_EXPERTS[0]?.refusalTemplates;
    expect(templates?.no_evidence.length).toBeGreaterThan(0);
    expect(templates?.insufficient_support.length).toBeGreaterThan(0);
    expect(templates?.out_of_scope.length).toBeGreaterThan(0);
    expect(templates?.unavailable.length).toBeGreaterThan(0);
  });

  it("is labelled unevaluated, because no eval set has run for it (F36)", () => {
    expect(PROVISIONAL_EXPERTS[0]?.evaluationSetVersion).toBe("unevaluated");
  });

  it("grants itself no collection bindings and no tools, so it cannot widen what retrieval may reach", () => {
    const expert = PROVISIONAL_EXPERTS[0];
    expect(expert?.collectionBindings).toEqual([]);
    expect(expert?.toolKeys).toEqual([]);
    expect(expert?.limits.toolCalls).toBe(0);
  });
});

describe("resolveExpertAccess", () => {
  it("allows an expert whose service the membership holds", async () => {
    const access = await resolveExpertAccess({
      context: contextFor(),
      expertKey: KEY,
      projectId: null,
      catalog: catalogWith(GRANT),
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(access.ok).toBe(true);
    if (access.ok) expect(access.serviceKey).toBe("uav-compliance");
  });

  it("refuses when the catalog grants nothing, without saying whether the expert exists (#13(2))", async () => {
    const unknown = await resolveExpertAccess({
      context: contextFor(),
      expertKey: "an-expert-that-does-not-exist",
      projectId: null,
      catalog: CLOSED_CATALOG,
      loadRelease: provisionalReleases().loadRelease,
    });
    const notGranted = await resolveExpertAccess({
      context: contextFor(),
      expertKey: KEY,
      projectId: null,
      catalog: CLOSED_CATALOG,
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(unknown).toEqual(notGranted);
    expect(notGranted.ok).toBe(false);
    if (!notGranted.ok) expect(notGranted.key).toBe("expert_not_permitted");
  });

  it("refuses an expert whose service the membership does not hold, however the request is phrased", async () => {
    // The service list is computed server-side from the membership; nothing in a request can extend
    // it, so the fail-closed path is a context with an empty list (the value today's Data API gives).
    const access = await resolveExpertAccess({
      context: contextFor({ permittedServiceKeys: [] }),
      expertKey: KEY,
      projectId: null,
      catalog: catalogWith(GRANT),
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(access.ok).toBe(false);
    if (!access.ok) expect(access.key).toBe("out_of_scope");
  });

  it("treats a posted projectId as a filter the context must already allow (#16 N5)", async () => {
    const outside = await resolveExpertAccess({
      context: contextFor({ permittedProjectIds: [] }),
      expertKey: KEY,
      projectId: PROJECT_SITE_A,
      catalog: catalogWith(GRANT),
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(outside.ok).toBe(false);

    const inside = await resolveExpertAccess({
      context: contextFor(),
      expertKey: KEY,
      projectId: PROJECT_SITE_A,
      catalog: catalogWith(GRANT),
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(inside.ok).toBe(true);
    if (inside.ok) expect(inside.projectId).toBe(PROJECT_SITE_A);
  });

  it("refuses a project the expert's own grant does not cover", async () => {
    const other = "41000000-0000-4000-8000-000000000009";
    const access = await resolveExpertAccess({
      // Both projects are permitted to the member; the grant narrows to one of them.
      context: contextFor({ permittedProjectIds: [PROJECT_SITE_A, other] }),
      expertKey: KEY,
      projectId: other,
      catalog: catalogWith({ ...GRANT, projectIds: [PROJECT_SITE_A] }),
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(access.ok).toBe(false);
    if (!access.ok) expect(access.key).toBe("out_of_scope");
  });

  it("the refusal names no expert, no service and no project", async () => {
    const access = await resolveExpertAccess({
      context: contextFor({ permittedServiceKeys: [] }),
      expertKey: KEY,
      projectId: PROJECT_SITE_A,
      catalog: catalogWith(GRANT),
      loadRelease: provisionalReleases().loadRelease,
    });
    const text = JSON.stringify(access);
    expect(text).not.toContain(PROJECT_SITE_A);
    expect(text).not.toContain("uav-compliance");
    expect(text).not.toContain(KEY);
  });

  it("the catalog read sees the context, so a later table-backed read can scope itself", async () => {
    const seen: unknown[] = [];
    const access = await resolveExpertAccess({
      context: contextFor(),
      expertKey: KEY,
      projectId: null,
      catalog: {
        grants: async (ctx) => {
          seen.push(ctx.organisationId);
          return [{ ...GRANT, expertVersion: PROVISIONAL_VERSION, projectIds: [] }];
        },
      },
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(access.ok).toBe(true);
    expect(seen).toEqual([ORG_COMPANY1]);
  });

});

describe("the definition comes from the published release (T-117 PR-3c, #297 D-3)", () => {
  /** A release that differs from the in-code fixture in every field a run reads. */
  const RELEASED = {
    ...PROVISIONAL,
    version: "2.1.0",
    collectionBindings: ["51000000-0000-4000-8000-000000000001"],
    limits: { ...PROVISIONAL.limits, evidenceChunks: 5, maxOutputTokens: 700, stageDeadlineMs: 12_000 },
    refusalTemplates: {
      no_evidence: "Released: nothing you can read answers this.",
      insufficient_support: "Released: the documents do not support an answer.",
      out_of_scope: "Released: outside this expert.",
      unavailable: "Released: try again shortly.",
    },
  };
  const BODY = "SYNTHETIC_RELEASED_PROMPT_BODY";
  const released = (rows = [releaseRowFor(RELEASED, ORG_COMPANY1, { prompt_body: BODY })]) => configDbReturning(() => rows);
  const grant = catalogWith({ ...GRANT, expertVersion: "2.1.0" });

  it("a granted, published expert resolves with the release's definition, policy and instruction", async () => {
    const db = released();
    const access = await resolveExpertAccess({ context: contextFor(), expertKey: KEY, projectId: null, catalog: grant, loadRelease: db.loadRelease });
    if (!access.ok) throw new Error("the released expert should resolve");
    expect(access.expert.version).toBe("2.1.0");
    expect(access.expert.collectionBindings).toEqual(RELEASED.collectionBindings);
    expect(access.expert.refusalTemplates).toEqual(RELEASED.refusalTemplates);
    expect(access.expert.refusalTemplates).not.toEqual(PROVISIONAL.refusalTemplates);
    expect(access.instruction).toBe(BODY);
    expect(access.instruction).not.toBe(PROVISIONAL_PROMPT_BODY);
    const policy = composePolicy(access.expert);
    expect(policy.limits).toEqual({ evidenceChunks: 5, maxOutputTokens: 700, stageDeadlineMs: 12_000 });
    expect(policy.refusalTemplates).toEqual(RELEASED.refusalTemplates);
    expect(policy.version).toBe("2.1.0");
    expect(policy.key).toBe(KEY);
    expect(policy.modelChains.verify).toEqual(["claude"]);
    expect(policy.modelChains.compose).toEqual(RELEASED.modelChains.compose);
    expect(db.opens()).toBe(1);
  });

  it("asks the loader for the context's organisation and the grant's key and version, and nothing else", async () => {
    const db = released();
    await resolveExpertAccess({ context: contextFor(), expertKey: KEY, projectId: null, catalog: grant, loadRelease: db.loadRelease });
    expect(db.loads).toEqual([[ORG_COMPANY1, KEY, "2.1.0"]]);
  });

  it("findExpert returns the release, and instructionFor its prompt body", async () => {
    const db = released();
    const release = await findExpert(
      contextFor(),
      { expertKey: KEY, expertVersion: "2.1.0", serviceKey: ServiceKey.parse("uav-compliance"), projectIds: [] },
      db.loadRelease,
    );
    if (release === null) throw new Error("the release should load");
    expect(release.expert.definition.version).toBe("2.1.0");
    expect(instructionFor(release)).toBe(BODY);
  });

  it("CONFIG_DB is not opened for an expert that is not granted", async () => {
    const { db, access } = check({ catalog: CLOSED_CATALOG });
    expect((await access).ok).toBe(false);
    expect(db.opens()).toBe(0);
  });

  it("CONFIG_DB is not opened when the service or the project is out of scope", async () => {
    const service = check({ context: contextFor({ permittedServiceKeys: [] }) });
    expect(await service.access).toMatchObject({ ok: false, key: "out_of_scope" });
    const project = check({ context: contextFor({ permittedProjectIds: [] }), projectId: PROJECT_SITE_A });
    expect(await project.access).toMatchObject({ ok: false, key: "out_of_scope" });
    expect([service.db.opens(), project.db.opens()]).toEqual([0, 0]);
  });

  it("zero rows (unpublished, withdrawn, switched off, another tenant) is the same refusal as no grant", async () => {
    const empty = configDbReturning(() => []);
    const refused = await resolveExpertAccess({ context: contextFor(), expertKey: KEY, projectId: null, catalog: grant, loadRelease: empty.loadRelease });
    expect(refused).toEqual(await check({ catalog: CLOSED_CATALOG }).access);
    expect(empty.opens()).toBe(1);
  });

  it("a company2 context asks for company2, and company1's release is not served to it", async () => {
    const db = provisionalReleases(ORG_COMPANY1);
    const access = await resolveExpertAccess({
      context: contextFor({ organisationId: ORG_COMPANY2, host: "company2.terraoi.app" }),
      expertKey: KEY,
      projectId: null,
      catalog: catalogWith(GRANT),
      loadRelease: db.loadRelease,
    });
    expect(access).toMatchObject({ ok: false, key: "expert_not_permitted" });
    expect(db.loads).toEqual([[ORG_COMPANY2, KEY, PROVISIONAL_VERSION]]);
  });

  it("a grant pinned to v1 is never served v2, even by a store that returns it", async () => {
    const v2 = configDbReturning(() => [releaseRowFor({ ...PROVISIONAL, version: "2.0.0" })]);
    const pinned = catalogWith({ ...GRANT, expertVersion: "1.0.0" });
    const input = { context: contextFor(), expertKey: KEY, projectId: null, catalog: pinned };
    await expect(resolveExpertAccess({ ...input, loadRelease: v2.loadRelease })).rejects.toBeInstanceOf(ExpertCatalogUnavailable);
    expect(v2.loads).toEqual([[ORG_COMPANY1, KEY, "1.0.0"]]);

    // The same guard when the loader itself is wrong, not only the rows under it.
    const loaded = await provisionalReleases().loadRelease(contextFor(), {
      expertKey: KEY,
      expertVersion: PROVISIONAL_VERSION,
      serviceKey: "uav-compliance",
      status: "published",
    });
    await expect(resolveExpertAccess({ ...input, loadRelease: async () => loaded })).rejects.toMatchObject({ kind: "backend_failure" });
  });

  it("no loader, or a read that fails, is unavailable: never a refusal and never an in-code definition", async () => {
    await expect(check({ loadRelease: null }).access).rejects.toMatchObject({ kind: "not_configured" });
    const failing = configDbReturning(() => {
      throw new Error("planted-driver-detail postgres://planted");
    });
    const error = await check({ loadRelease: failing.loadRelease }).access.then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ExpertCatalogUnavailable);
    expect(error).toMatchObject({ kind: "backend_failure" });
    expect(String((error as Error).message)).not.toContain("planted");
  });

  it("no refusal or error carries the prompt body, a model chain or a collection id", async () => {
    // The release under every case really holds the sentinels this test looks for.
    const row = releaseRowFor(RELEASED, ORG_COMPANY1, { prompt_body: BODY });
    expect(JSON.stringify(row)).toMatch(/SYNTHETIC_RELEASED_PROMPT_BODY/);
    expect(JSON.stringify(row)).toMatch(/51000000/);
    const input = { expertKey: KEY, projectId: null, catalog: grant, loadRelease: released([row]).loadRelease };
    const service = await resolveExpertAccess({ ...input, context: contextFor({ permittedServiceKeys: [] }) });
    const project = await resolveExpertAccess({ ...input, context: contextFor({ permittedProjectIds: [] }), projectId: PROJECT_SITE_A });
    // The one path that refuses with the release already in hand: it was loaded, but for another pin.
    const loaded = await released([row]).loadRelease(contextFor(), { expertKey: KEY, expertVersion: "2.1.0", serviceKey: "uav-compliance", status: "published" });
    expect(loaded.ok).toBe(true);
    const error = await resolveExpertAccess({ ...input, context: contextFor(), catalog: catalogWith({ ...GRANT, expertVersion: "1.0.0" }), loadRelease: async () => loaded }).then(
      () => null,
      (thrown: unknown) => thrown as Error,
    );
    expect(error).toBeInstanceOf(ExpertCatalogUnavailable);
    const text = JSON.stringify([service, project, { ...error, message: error?.message, stack: error?.stack }]);
    expect(text).not.toMatch(/SYNTHETIC|local_box|workers_ai|51000000/);
  });

  it("the provisional fixtures agree with each other", async () => {
    const grants = await provisionalCatalog().grants(contextFor());
    expect(grants.map((g) => [g.expertKey, g.expertVersion])).toEqual(PROVISIONAL_EXPERTS.map((e) => [e.key, e.version]));
    expect(provisionalExpert(KEY)).toBe(PROVISIONAL);
    expect(PROVISIONAL_PROMPT_BODY).not.toMatch(/claude|openai|deepseek|openrouter|workers_ai/i);
  });
});

describe("the actor never comes from the caller", () => {
  it("no input to the access check carries a user id, and no refusal mentions one", async () => {
    const access = await resolveExpertAccess({
      context: contextFor({ permittedServiceKeys: [] }),
      expertKey: KEY,
      projectId: null,
      catalog: catalogWith(GRANT),
      loadRelease: provisionalReleases().loadRelease,
    });
    expect(JSON.stringify(access)).not.toContain(USER_A2);
    expect(ORG_COMPANY1.length).toBeGreaterThan(0);
  });
});
