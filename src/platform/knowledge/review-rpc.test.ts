import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { handlePublishKnowledgeVersion, handleReclassCollection, handleRevokeSource } from "./review-handlers";
import {
  createReviewRpcClient,
  RESTRICTED_RECLASS_MESSAGE,
  SAFE_REVIEW_RPC_MESSAGE,
  SOURCE_NOT_REVOKED_MESSAGE,
} from "./review-rpc";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER = "00000000-0000-4000-8000-0000000000a1";
const VERSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SOURCE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const DECISION_ID = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const COLLECTION = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const AUDIT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
// Synthetic publishable key (#366 ruling, FAQ-0027): not a real key and not JWT-shaped.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

function context(organisationId: string): TenantContext {
  return createTenantContext({
    organisationId,
    host: "company1.terraoi.test",
    userId: USER,
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-23T00:00:00.000Z",
  });
}

function recordingFetch(status: number, body: unknown): { fetchImpl: FetchImpl; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

describe("createReviewRpcClient", () => {
  it("reviewDecision posts through withTenantRpc with context org and never a body org", async () => {
    const t = recordingFetch(200, DECISION_ID);
    const client = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: t.fetchImpl,
    });
    const outcome = await client.reviewDecision({
      context: context(ORG_A),
      accessToken: TOKEN,
      sourceVersionId: VERSION,
      decision: "approve",
      reason: "looks good",
    });
    expect(outcome).toEqual({ ok: true, id: DECISION_ID });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.url).toContain("/rpc/review_decision_v1");
    const body = JSON.parse(String(t.calls[0]?.init?.body));
    expect(body.p_organisation_id).toBe(ORG_A);
    expect(body.p_source_version_id).toBe(VERSION);
    expect(body.p_decision).toBe("approve");
    expect(body.p_reason).toBe("looks good");
    // A second call with a different context must not reuse the first org.
    const t2 = recordingFetch(200, DECISION_ID);
    const client2 = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: t2.fetchImpl,
    });
    await client2.reviewDecision({
      context: context(ORG_B),
      accessToken: TOKEN,
      sourceVersionId: VERSION,
      decision: "reject",
    });
    const body2 = JSON.parse(String(t2.calls[0]?.init?.body));
    expect(body2.p_organisation_id).toBe(ORG_B);
    expect(body2.p_decision).toBe("reject");
    expect(body2.p_reason).toBeUndefined();
  });

  it("setSourceAuthority sends the version and the value, and checks both and the answer (#708)", async () => {
    const run = (status: number, body: unknown, over: Record<string, unknown> = {}) => {
      const t = recordingFetch(status, body);
      const client = createReviewRpcClient({
        postgrestBaseUrl: "https://postgrest.test",
        publishableKey: PUBLISHABLE_KEY,
        fetchImpl: t.fetchImpl,
      });
      const input = { context: context(ORG_A), accessToken: TOKEN, sourceVersionId: VERSION, authority: "vendor_manual" as const };
      return client.setSourceAuthority({ ...input, ...over }).then((outcome) => ({ outcome, calls: t.calls }));
    };
    const set = await run(200, true);
    expect(set.outcome).toEqual({ ok: true, changed: true });
    expect(set.calls[0]?.url).toContain("/rpc/set_source_authority_v1");
    expect(JSON.parse(String(set.calls[0]?.init?.body))).toEqual({
      p_organisation_id: ORG_A,
      p_source_version_id: VERSION,
      p_authority: "vendor_manual",
    });
    expect((await run(200, false)).outcome).toEqual({ ok: true, changed: false });
    expect((await run(200, null)).outcome).toMatchObject({ ok: false, kind: "backend_failure" });
    expect((await run(403, { code: "42501", details: "needs_other_reviewer" })).outcome).toMatchObject({ ok: false, kind: "tenancy" });
    expect((await run(400, { code: "22023", details: "not_for_this_kind" })).outcome).toMatchObject({ ok: false, kind: "rejected" });
    for (const over of [{ sourceVersionId: "x" }, { authority: "sop" }]) {
      const bad = await run(200, true, over);
      expect(bad.outcome).toMatchObject({ ok: false, kind: "validation" });
      expect(bad.calls).toHaveLength(0);
    }
  });

  it("publishKnowledgeVersion and revokeSource validate ids and map tenancy refusals", async () => {
    const ok = recordingFetch(200, VERSION);
    const client = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: ok.fetchImpl,
    });
    const published = await client.publishKnowledgeVersion({
      context: context(ORG_A),
      accessToken: TOKEN,
      sourceVersionId: VERSION,
    });
    expect(published).toEqual({ ok: true, id: VERSION });
    expect(ok.calls[0]?.url).toContain("/rpc/publish_knowledge_version_v1");

    const revoked = await client.revokeSource({
      context: context(ORG_A),
      accessToken: TOKEN,
      sourceId: SOURCE,
      reason: "wrong doc",
    });
    expect(revoked).toEqual({ ok: true });
    expect(ok.calls[1]?.url).toContain("/rpc/revoke_source_v1");
    const revokeBody = JSON.parse(String(ok.calls[1]?.init?.body));
    expect(revokeBody.p_organisation_id).toBe(ORG_A);
    expect(revokeBody.p_source_id).toBe(SOURCE);

    const bad = await client.publishKnowledgeVersion({
      context: context(ORG_A),
      accessToken: TOKEN,
      sourceVersionId: "not-a-uuid",
    });
    expect(bad).toEqual({ ok: false, kind: "validation", message: SAFE_REVIEW_RPC_MESSAGE.validation });

    const tenancy = recordingFetch(401, { code: "42501", message: "not permitted to review knowledge" });
    const clientTenancy = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: tenancy.fetchImpl,
    });
    const refused = await clientTenancy.reviewDecision({
      context: context(ORG_A),
      accessToken: TOKEN,
      sourceVersionId: VERSION,
      decision: "approve",
    });
    expect(refused).toEqual({ ok: false, kind: "tenancy", message: SAFE_REVIEW_RPC_MESSAGE.tenancy });
    expect(JSON.stringify(refused)).not.toContain("not permitted");
  });

  it("reclassCollection posts through withTenantRpc with context org and never a body org", async () => {
    const t = recordingFetch(200, AUDIT_ID);
    const client = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: t.fetchImpl,
    });
    const outcome = await client.reclassCollection({
      context: context(ORG_A),
      accessToken: TOKEN,
      collectionId: COLLECTION,
      newDataClass: "internal",
    });
    expect(outcome).toEqual({ ok: true, id: AUDIT_ID });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.url).toContain("/rpc/review_reclass_v1");
    const body = JSON.parse(String(t.calls[0]?.init?.body));
    expect(body.p_organisation_id).toBe(ORG_A);
    expect(body.p_collection_id).toBe(COLLECTION);
    expect(body.p_new_data_class).toBe("internal");
    expect(body).not.toHaveProperty("organisation_id");
    // A second call with a different context must not reuse the first org.
    const t2 = recordingFetch(200, AUDIT_ID);
    const client2 = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: t2.fetchImpl,
    });
    await client2.reclassCollection({
      context: context(ORG_B),
      accessToken: TOKEN,
      collectionId: COLLECTION,
      newDataClass: "client_confidential",
    });
    const body2 = JSON.parse(String(t2.calls[0]?.init?.body));
    expect(body2.p_organisation_id).toBe(ORG_B);
    expect(body2.p_new_data_class).toBe("client_confidential");
  });

  it("reclassCollection validates uuid and data class; refuses restricted at the client", async () => {
    const t = recordingFetch(200, AUDIT_ID);
    const client = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: t.fetchImpl,
    });
    const badId = await client.reclassCollection({
      context: context(ORG_A),
      accessToken: TOKEN,
      collectionId: "not-a-uuid",
      newDataClass: "internal",
    });
    expect(badId).toEqual({ ok: false, kind: "validation", message: SAFE_REVIEW_RPC_MESSAGE.validation });
    expect(t.calls).toHaveLength(0);

    const badClass = await client.reclassCollection({
      context: context(ORG_A),
      accessToken: TOKEN,
      collectionId: COLLECTION,
      newDataClass: "secret",
    });
    expect(badClass).toEqual({ ok: false, kind: "validation", message: SAFE_REVIEW_RPC_MESSAGE.validation });
    expect(t.calls).toHaveLength(0);

    const restricted = await client.reclassCollection({
      context: context(ORG_A),
      accessToken: TOKEN,
      collectionId: COLLECTION,
      newDataClass: "restricted",
    });
    expect(restricted).toEqual({ ok: false, kind: "validation", message: RESTRICTED_RECLASS_MESSAGE });
    expect(t.calls).toHaveLength(0);

    const tenancy = recordingFetch(401, { code: "42501", message: "not permitted to reclass knowledge" });
    const clientTenancy = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: tenancy.fetchImpl,
    });
    const refused = await clientTenancy.reclassCollection({
      context: context(ORG_A),
      accessToken: TOKEN,
      collectionId: COLLECTION,
      newDataClass: "public",
    });
    expect(refused).toEqual({ ok: false, kind: "tenancy", message: SAFE_REVIEW_RPC_MESSAGE.tenancy });
    expect(JSON.stringify(refused)).not.toContain("not permitted");
  });
});

// review_reclass_v1 filters by id and organisation in one predicate, so an unknown collection and
// another organisation's collection raise the same P0002; PostgREST answers it with HTTP 500.
describe("a target that is not in this workspace", () => {
  const reclassAgainst = (status: number, body: unknown) =>
    createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: recordingFetch(status, body).fetchImpl,
    });

  it("reclass answers 409 constraint with the fixed text, not an outage", async () => {
    const client = reclassAgainst(500, { code: "P0002", message: "no such collection" });
    const input = { context: context(ORG_A), accessToken: TOKEN, collectionId: COLLECTION, newDataClass: "internal" };
    const outcome = await client.reclassCollection(input);
    expect(outcome).toEqual({ ok: false, kind: "constraint", message: SAFE_REVIEW_RPC_MESSAGE.constraint });

    const response = await handleReclassCollection(
      new Request("https://company1.terraoi.test/api/knowledge/review/reclass", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://company1.terraoi.test" },
        body: JSON.stringify({ collectionId: COLLECTION, newDataClass: "internal" }),
      }),
      { resolveContext: async () => ({ ok: true, context: context(ORG_A) }), accessToken: async () => TOKEN, client },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "constraint", message: SAFE_REVIEW_RPC_MESSAGE.constraint },
    });
  });

  it("a 500 with any other code is still an outage", async () => {
    for (const code of ["P0003", "XX000", "53100"]) {
      const outcome = await reclassAgainst(500, { code }).reclassCollection({
        context: context(ORG_A),
        accessToken: TOKEN,
        collectionId: COLLECTION,
        newDataClass: "internal",
      });
      expect(outcome).toMatchObject({ ok: false, kind: "backend_failure" });
    }
  });
});

// #688: a revoke that Postgres rolled back to end a deadlock is run once more, and only that failure.
describe("a version that is not newer than the current one (#631)", () => {
  const answer = (details: string | null) =>
    createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: recordingFetch(400, { code: "22023", message: "synthetic database text", details }).fetchImpl,
    });
  const target = { context: context(ORG_A), accessToken: TOKEN, sourceVersionId: VERSION };

  it("approve and publish say that a newer version is published", async () => {
    const expected = { ok: false, kind: "newer_version", message: "A newer version is already published." };
    expect(await answer("newer_version").reviewDecision({ ...target, decision: "approve" })).toEqual(expected);
    expect(await answer("newer_version").publishKnowledgeVersion(target)).toEqual(expected);
  });

  it("any other refusal with the same code keeps the general message", async () => {
    for (const details of [null, "identical_note"]) {
      const outcome = await answer(details).publishKnowledgeVersion(target);
      expect(outcome).toEqual({ ok: false, kind: "rejected", message: SAFE_REVIEW_RPC_MESSAGE.rejected });
    }
  });

  it("the route answers 409 with the same code and sentence", async () => {
    const response = await handlePublishKnowledgeVersion(
      new Request("https://company1.terraoi.test/api/knowledge/review/publish", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://company1.terraoi.test" },
        body: JSON.stringify({ sourceVersionId: VERSION }),
      }),
      {
        resolveContext: async () => ({ ok: true, context: context(ORG_A) }),
        accessToken: async () => TOKEN,
        client: answer("newer_version"),
      },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "newer_version", message: "A newer version is already published." },
    });
  });
});

describe("a revoke that meets a deadlock", () => {
  type Answer = { status: number; body: unknown } | "no answer";
  const DEADLOCK: Answer = { status: 500, body: { code: "40P01", message: "deadlock detected" } };
  const DONE: Answer = { status: 200, body: null };

  /** Answers the nth request with the nth answer; one request too many fails the test. */
  function revokeAgainst(...answers: Answer[]) {
    const bodies: string[] = [];
    const client = createReviewRpcClient({
      postgrestBaseUrl: "https://postgrest.test",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async (_url, init) => {
        const answer = answers[bodies.length];
        bodies.push(String(init?.body));
        if (answer === undefined) throw new Error("one request too many");
        if (answer === "no answer") throw new TypeError("fetch failed");
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      },
    });
    const input = { context: context(ORG_A), accessToken: TOKEN, sourceId: SOURCE, reason: "wrong doc" };
    return { client, bodies, revoke: () => client.revokeSource(input) };
  }

  it("runs the same revoke once more, and reports success", async () => {
    const t = revokeAgainst(DEADLOCK, DONE);
    expect(await t.revoke()).toEqual({ ok: true });
    expect(t.bodies).toHaveLength(2);
    expect(t.bodies[1]).toBe(t.bodies[0]);
  });

  it("tells the reviewer that the source was not revoked when the retry deadlocks too", async () => {
    const t = revokeAgainst(DEADLOCK, DEADLOCK);
    const response = await handleRevokeSource(
      new Request("https://company1.terraoi.test/api/knowledge/review/revoke", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://company1.terraoi.test" },
        body: JSON.stringify({ sourceId: SOURCE }),
      }),
      { resolveContext: async () => ({ ok: true, context: context(ORG_A) }), accessToken: async () => TOKEN, client: t.client },
    );
    expect(t.bodies).toHaveLength(2);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "backend_failure", message: "The source was not revoked. Please try again." },
    });
  });

  it("says the same when the database refuses the retry for another reason", async () => {
    const t = revokeAgainst(DEADLOCK, { status: 500, body: { code: "57014", message: "canceling statement" } });
    // 57014 is five digits, so withTenantRpc hands the code on: the database rolled the call back.
    expect(await t.revoke()).toEqual({ ok: false, kind: "backend_failure", message: SOURCE_NOT_REVOKED_MESSAGE });
  });

  it("does not claim that when the retry has no answer, because the revoke may have been committed", async () => {
    const t = revokeAgainst(DEADLOCK, "no answer");
    expect(await t.revoke()).toEqual({
      ok: false,
      kind: "backend_failure",
      message: SAFE_REVIEW_RPC_MESSAGE.backend_failure,
    });
  });

  it("keeps the permission message when the retry is refused", async () => {
    const t = revokeAgainst(DEADLOCK, { status: 403, body: { code: "42501", message: "not permitted" } });
    expect(await t.revoke()).toEqual({ ok: false, kind: "tenancy", message: SAFE_REVIEW_RPC_MESSAGE.tenancy });
  });

  it("does not retry any other failure", async () => {
    const others: Answer[] = [
      { status: 500, body: { code: "40001" } },
      { status: 500, body: { code: "57014" } },
      { status: 503, body: { code: "PGRST001" } },
      { status: 403, body: { code: "42501" } },
      "no answer",
    ];
    for (const other of others) {
      const t = revokeAgainst(other, DONE);
      expect((await t.revoke()).ok).toBe(false);
      expect(t.bodies).toHaveLength(1);
    }
  });
});
