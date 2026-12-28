import { describe, expect, it, vi } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { TenantResolution } from "@/platform/tenancy/resolve-tenant-context";

import type { ReviewTextOutcome } from "./review-text";
import { handleReviewText, type ReviewTextDeps } from "./review-text-handlers";

const ORG = "11111111-1111-4111-8111-111111111111";
const VERSION = "71000000-0000-4000-8000-000000000001";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const ORIGIN = "https://company1.terraoi.test";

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

function request(body: unknown, origin: string | null = ORIGIN): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (origin !== null) headers.origin = origin;
  return new Request(`${ORIGIN}/api/knowledge/review/text`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const page: ReviewTextOutcome = {
  ok: true,
  text: {
    readingPage: 0,
    readingPageCount: 2,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 1, page: 2 }],
    textCuts: [],
    units: [{ unitIndex: 0, page: 1, section: null, table: null, text: "Synthetic.", lowOcrConfidence: false, includesHidden: false }],
  },
};

function deps(outcome: ReviewTextOutcome = page, resolution?: TenantResolution) {
  const read = vi.fn(async () => outcome);
  const value: ReviewTextDeps = {
    resolveContext: async () => resolution ?? { ok: true, context: context() },
    accessToken: async () => TOKEN,
    read,
  };
  return { read, deps: value };
}

describe("handleReviewText", () => {
  it("returns the reading page for the resolved context", async () => {
    const { read, deps: d } = deps();
    const response = await handleReviewText(request({ sourceVersionId: VERSION, readingPage: 0 }), d);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(page.ok ? page.text : null);
    expect(read).toHaveBeenCalledWith(
      { context: context(), accessToken: TOKEN },
      { sourceVersionId: VERSION, readingPage: 0 },
    );
  });

  it("refuses a body that names an organisation", async () => {
    const { read, deps: d } = deps();
    const response = await handleReviewText(request({ sourceVersionId: VERSION, readingPage: 0, organisationId: ORG }), d);
    expect(response.status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses another origin and a missing session before reading", async () => {
    const other = deps();
    expect((await handleReviewText(request({ sourceVersionId: VERSION, readingPage: 0 }, "https://evil.test"), other.deps)).status).toBe(403);
    expect(other.read).not.toHaveBeenCalled();
    const none = deps(page, { ok: false, reason: "no_session" });
    expect((await handleReviewText(request({ sourceVersionId: VERSION, readingPage: 0 }), none.deps)).status).toBe(401);
    expect(none.read).not.toHaveBeenCalled();
  });

  it.each([
    ["not_permitted", 403, "forbidden"],
    ["not_found", 404, "not_found"],
    ["unavailable", 503, "internal_error"],
    ["invalid", 400, "invalid_request"],
  ] as const)("maps %s to %i", async (reason, status, code) => {
    const { deps: d } = deps({ ok: false, reason });
    const response = await handleReviewText(request({ sourceVersionId: VERSION, readingPage: 0 }), d);
    expect(response.status).toBe(status);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code);
  });
});
