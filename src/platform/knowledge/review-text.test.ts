import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { readReviewText } from "./review-text";

/** #848 / ADR-0022: the client for the full extracted text of a waiting document. */

const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const ORG = "11111111-1111-4111-8111-111111111111";
const VERSION = "71000000-0000-4000-8000-000000000001";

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
const unit = {
  reading_page: 1,
  reading_page_count: 3,
  unit_index: 1,
  page: 2,
  section: null,
  table_ref: null,
  body_text: "Synthetic page 2.",
  low_ocr_confidence: true,
  includes_hidden: true,
  data_class: "internal",
  text_source: "artifacts",
  low_confidence_pages: [{ reading_page: 1, page: 2 }],
  text_cuts: [{ reading_page: 2, page: 3, certain: true }, { reading_page: null, page: null, certain: false }],
};

describe("readReviewText", () => {
  it("asks for one reading page of the context's organisation with the user's own token", async () => {
    const { calls, deps } = backend(200, [unit]);
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: 1 }, deps)).toEqual({
      ok: true,
      text: {
        readingPage: 1,
        readingPageCount: 3,
        dataClass: "internal",
        textSource: "artifacts",
        lowConfidencePages: [{ readingPage: 1, page: 2 }],
        textCuts: [{ readingPage: 2, page: 3, certain: true }, { readingPage: null, page: null, certain: false }],
        units: [{ unitIndex: 1, page: 2, section: null, table: null, text: "Synthetic page 2.", lowOcrConfidence: true, includesHidden: true }],
      },
    });
    expect(calls).toEqual([
      {
        url: "https://postgrest.test/rpc/read_knowledge_review_text_v2",
        body: { p_source_version_id: VERSION, p_reading_page: 1, p_organisation_id: ORG },
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });

  it("reads a document with no extracted text as empty", async () => {
    const empty = { ...unit, reading_page: 0, reading_page_count: 1, unit_index: null, page: null, body_text: null, low_ocr_confidence: false, text_source: "none", low_confidence_pages: [], text_cuts: [] };
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: 0 }, backend(200, [empty]).deps)).toEqual({
      ok: true,
      text: { readingPage: 0, readingPageCount: 1, dataClass: "internal", textSource: "none", lowConfidencePages: [], textCuts: [], units: [] },
    });
  });

  it("reads no rows as not found", async () => {
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: 0 }, backend(200, []).deps)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("tells a refusal apart from an outage", async () => {
    const refused = { code: "42501", message: "not permitted to review knowledge" };
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: 0 }, backend(403, refused).deps)).toEqual({
      ok: false,
      reason: "not_permitted",
    });
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: 0 }, backend(500, { message: "down" }).deps)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(
      await readReviewText(
        caller,
        { sourceVersionId: VERSION, readingPage: 0 },
        backend(400, { code: "22023", message: "reading page past the end" }).deps,
      ),
    ).toEqual({ ok: false, reason: "invalid" });
  });

  it.each([
    ["an extra column", [{ ...unit, organisation_id: ORG }]],
    ["a missing low-confidence flag", [{ ...unit, low_ocr_confidence: undefined }]],
    ["no answer on whether cells were hidden (#463)", [{ ...unit, includes_hidden: undefined }]],
    ["no answer on whether text was cut (#876)", [{ ...unit, text_cuts: undefined }]],
    ["a class M1 does not ingest", [{ ...unit, data_class: "restricted" }]],
    ["another reading page", [{ ...unit, reading_page: 2 }]],
    ["something that is not a list", { ...unit }],
  ])("fails closed on %s", async (_name, body) => {
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: 1 }, backend(200, body).deps)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("sends nothing without an access token", async () => {
    const { calls, deps } = backend(200, [unit]);
    expect(await readReviewText({ ...caller, accessToken: "" }, { sourceVersionId: VERSION, readingPage: 1 }, deps)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(calls).toEqual([]);
  });

  it("sends nothing for a malformed request", async () => {
    const { calls, deps } = backend(200, [unit]);
    expect(await readReviewText(caller, { sourceVersionId: "nope", readingPage: 0 }, deps)).toEqual({ ok: false, reason: "invalid" });
    expect(await readReviewText(caller, { sourceVersionId: VERSION, readingPage: -1 }, deps)).toEqual({ ok: false, reason: "invalid" });
    expect(calls).toEqual([]);
  });
});
