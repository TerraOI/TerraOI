import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { listPublishedSources, listReviewQueue, listUploadCollections } from "./document-lists";

/** #554 / ADR-0019: the clients for the two reads behind the document pages. */

// Synthetic publishable key (#366 ruling, FAQ-0027): not a real key and not JWT-shaped.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const ORG = "11111111-1111-4111-8111-111111111111";
const COLLECTION = "51000000-0000-4000-8000-000000000001";
const VERSION = "71000000-0000-4000-8000-000000000001";
const SOURCE = "61000000-0000-4000-8000-000000000001";

function context(): TenantContext {
  return createTenantContext({
    organisationId: ORG,
    host: "company1.terraoi.test",
    userId: "00000000-0000-4000-8000-0000000000a1",
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: [],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-12-23T00:00:00Z",
  });
}

function backend(status: number, body: unknown) {
  const calls: { url: string; body: unknown; authorization: string | null }[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { calls, deps: { postgrestBaseUrl: "https://postgrest.test", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}

const caller = { context: context(), accessToken: TOKEN };
const collection = { id: COLLECTION, name: "UAV reference", data_class: "public", project_name: null };
const waiting = {
  source_version_id: VERSION,
  collection_name: "UAV reference",
  project_name: "Site A",
  kind: "upload",
  filename: "synthetic.pdf",
  data_class: "internal",
  created_at: "2026-12-20T09:30:00.123456+00:00",
  low_ocr_confidence: true,
  approved: false,
  may_decide: true,
  passage_count: 3,
  excerpt: "Synthetic text.",
  has_more: false,
  earlier_outcome: null,
  earlier_at: null,
  earlier_collection_name: null,
  text_missing: null,
  content_may_be_missing: false,
  includes_hidden: false,
  authority: "unclassified",
  authority_choices: ["unclassified", "vendor_manual"],
};

describe("listUploadCollections", () => {
  it("asks for the context's organisation with the user's own token", async () => {
    const { calls, deps } = backend(200, [collection]);
    expect(await listUploadCollections(caller, deps)).toEqual({
      ok: true,
      collections: [{ id: COLLECTION, name: "UAV reference", dataClass: "public", projectName: null }],
    });
    expect(calls).toEqual([
      {
        url: "https://postgrest.test/rpc/list_upload_collections_v1",
        body: { p_organisation_id: ORG },
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });

  it.each([
    ["an extra column", [{ ...collection, organisation_id: ORG }]],
    ["a class M1 does not ingest", [{ ...collection, data_class: "restricted" }]],
    ["something that is not a list", { ...collection }],
  ])("fails closed on %s", async (_name, body) => {
    expect(await listUploadCollections(caller, backend(200, body).deps)).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("listReviewQueue", () => {
  it("returns the waiting versions and whether the list was cut", async () => {
    const { calls, deps } = backend(200, [{ ...waiting, has_more: true }]);
    expect(await listReviewQueue(caller, deps)).toEqual({
      ok: true,
      hasMore: true,
      items: [
        {
          sourceVersionId: VERSION,
          collectionName: "UAV reference",
          projectName: "Site A",
          kind: "upload",
          filename: "synthetic.pdf",
          dataClass: "internal",
          createdAt: "2026-12-20T09:30:00.123456+00:00",
          lowOcrConfidence: true,
          approved: false,
          mayDecide: true,
          passageCount: 3,
          excerpt: "Synthetic text.",
          earlierCopy: null,
          textMissing: null,
          contentMayBeMissing: false,
          includesHidden: false,
          authority: "unclassified",
          authorityChoices: ["unclassified", "vendor_manual"],
        },
      ],
    });
    expect(calls[0]).toMatchObject({
      url: "https://postgrest.test/rpc/list_knowledge_review_queue_v5",
      body: { p_organisation_id: ORG },
    });
  });

  it("says that an identical file was rejected or revoked before (#643)", async () => {
    const earlier = { earlier_outcome: "rejected", earlier_at: "2026-12-01T10:00:00+00:00", earlier_collection_name: "GPR reference" };
    expect(await listReviewQueue(caller, backend(200, [{ ...waiting, ...earlier }]).deps)).toMatchObject({
      ok: true,
      items: [{ earlierCopy: { outcome: "rejected", at: "2026-12-01T10:00:00+00:00", collectionName: "GPR reference" } }],
    });
  });

  it.each([
    ["an outcome without its date", { earlier_outcome: "revoked", earlier_at: null, earlier_collection_name: "GPR reference" }],
    ["an unknown outcome", { earlier_outcome: "failed", earlier_at: "2026-12-01T10:00:00+00:00", earlier_collection_name: "GPR reference" }],
    ["no answer about earlier copies", { earlier_outcome: undefined }],
  ])("fails closed on %s rather than show the file as new (#643)", async (_what, over) => {
    expect(await listReviewQueue(caller, backend(200, [{ ...waiting, ...over }]).deps)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("says that text is missing, or that other content may be (#971)", async () => {
    const rows = [
      { ...waiting, text_missing: "certain" },
      { ...waiting, text_missing: "possible", content_may_be_missing: true },
    ];
    expect(await listReviewQueue(caller, backend(200, rows).deps)).toMatchObject({
      ok: true,
      items: [
        { textMissing: "certain", contentMayBeMissing: false },
        { textMissing: "possible", contentMayBeMissing: true },
      ],
    });
  });

  it.each([
    ["no answer on whether text is missing", { text_missing: undefined }],
    ["an unknown answer", { text_missing: "maybe" }],
    ["no answer on other content", { content_may_be_missing: undefined }],
  ])("fails closed on %s rather than show the document as complete (#971)", async (_what, over) => {
    expect(await listReviewQueue(caller, backend(200, [{ ...waiting, ...over }]).deps)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("says that a document includes hidden cells, and fails closed without that answer (#463)", async () => {
    expect(await listReviewQueue(caller, backend(200, [{ ...waiting, includes_hidden: true }]).deps)).toMatchObject({
      ok: true,
      items: [{ includesHidden: true }],
    });
    const unanswered = [{ ...waiting, includes_hidden: undefined }];
    expect(await listReviewQueue(caller, backend(200, unanswered).deps)).toEqual({ ok: false, reason: "unavailable" });
  });

  it.each([
    ["an unknown authority", { authority: "sop" }],
    ["no authority", { authority: undefined }],
    ["an unknown choice", { authority_choices: ["unclassified", "sop"] }],
    ["no answer on the choices", { authority_choices: undefined }],
  ])("fails closed on %s (#708)", async (_what, over) => {
    expect(await listReviewQueue(caller, backend(200, [{ ...waiting, ...over }]).deps)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("reads an empty queue as empty", async () => {
    expect(await listReviewQueue(caller, backend(200, []).deps)).toEqual({ ok: true, hasMore: false, items: [] });
  });

  it("tells a member who may not review apart from an outage", async () => {
    const refused = { code: "42501", message: "not permitted to review knowledge" };
    expect(await listReviewQueue(caller, backend(403, refused).deps)).toEqual({ ok: false, reason: "not_permitted" });
    expect(await listReviewQueue(caller, backend(500, { message: "down" }).deps)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("fails closed on a missing low-confidence flag rather than show the document as clean", async () => {
    const { low_ocr_confidence: _flag, ...unflagged } = waiting;
    void _flag;
    expect(await listReviewQueue(caller, backend(200, [unflagged]).deps)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("sends nothing without an access token", async () => {
    const { calls, deps } = backend(200, []);
    expect(await listReviewQueue({ ...caller, accessToken: "" }, deps)).toEqual({ ok: false, reason: "unavailable" });
    expect(calls).toEqual([]);
  });
});

describe("listPublishedSources (#708)", () => {
  const published = {
    source_id: SOURCE,
    source_version_id: VERSION,
    collection_name: "UAV reference",
    project_name: null,
    kind: "note",
    filename: null,
    published_at: "2026-12-20T09:30:00+00:00",
    excerpt: "Synthetic text.",
    authority: "field_note",
    authority_choices: ["unclassified", "field_note"],
    has_more: true,
  };

  it("reads the newest page, and the page after a version", async () => {
    const { calls, deps } = backend(200, [published]);
    expect(await listPublishedSources(caller, null, deps)).toEqual({
      ok: true,
      hasMore: true,
      items: [
        {
          sourceId: SOURCE,
          sourceVersionId: VERSION,
          collectionName: "UAV reference",
          projectName: null,
          kind: "note",
          filename: null,
          publishedAt: published.published_at,
          excerpt: "Synthetic text.",
          authority: "field_note",
          authorityChoices: ["unclassified", "field_note"],
        },
      ],
    });
    await listPublishedSources(caller, VERSION, deps);
    expect(calls.map(({ url, body }) => [url.split("/").pop(), body])).toEqual([
      ["list_published_sources_v2", { p_organisation_id: ORG }],
      ["list_published_sources_v2", { p_organisation_id: ORG, p_before: VERSION }],
    ]);
  });

  it("fails closed on an unknown authority, and tells a refusal from an outage", async () => {
    const unavailable = { ok: false, reason: "unavailable" };
    expect(await listPublishedSources(caller, null, backend(200, [{ ...published, authority: "sop" }]).deps)).toEqual(unavailable);
    expect(await listPublishedSources(caller, null, backend(500, {}).deps)).toEqual(unavailable);
    expect(await listPublishedSources(caller, null, backend(403, { code: "42501" }).deps)).toEqual({ ok: false, reason: "not_permitted" });
  });
});
