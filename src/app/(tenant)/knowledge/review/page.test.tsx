// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readChatPageState = vi.fn();
const pageHeaders = new Headers({ "x-toi-routed-host": "company1.terraoi.app" });
vi.mock("next/headers", () => ({ headers: async () => pageHeaders }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
}));
vi.mock("@/platform/chat/adapters", () => ({
  chatEnv: () => ({ SUPABASE_URL: "https://ref.example.test", SUPABASE_ANON_KEY: "sb_publishable_test" }),
  chatPostgrestBase: (env: { SUPABASE_URL: string }) => `${env.SUPABASE_URL}/rest/v1`,
  DEV_HOST_OPTIONS: {},
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
}));

const clientProps = vi.fn();
vi.mock("@/components/knowledge/document-review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/knowledge/document-review")>();
  return {
    ...actual,
    DocumentReview: (props: Parameters<typeof actual.DocumentReview>[0]) => {
      clientProps(props);
      return actual.DocumentReview(props);
    },
  };
});

import DocumentReviewPage from "./page";

const ORG = "10000000-0000-4000-8000-000000000001";
const fetchMock = vi.fn();
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({ kind: "ready", context: { organisationId: ORG }, accessToken: "user-token" });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  clientProps.mockReset();
  vi.unstubAllGlobals();
});

const row = {
  source_version_id: "71000000-0000-4000-8000-000000000001",
  collection_name: "UAV reference",
  project_name: null,
  kind: "upload",
  filename: "synthetic.pdf",
  data_class: "internal",
  created_at: "2026-12-20T09:30:00+00:00",
  low_ocr_confidence: true,
  approved: false,
  may_decide: true,
  passage_count: 1,
  excerpt: "Synthetic text.",
  has_more: false,
  earlier_outcome: null,
  earlier_at: null,
  earlier_collection_name: null,
  text_missing: null,
  content_may_be_missing: false,
  includes_hidden: false,
  authority: "unclassified",
  authority_choices: ["unclassified", "field_note"],
};

describe("document review page", () => {
  it("shows the queue the server returns for this reviewer, and leaks no token", async () => {
    fetchMock.mockResolvedValue(Response.json([row]));
    render(await DocumentReviewPage());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://ref.example.test/rest/v1/rpc/list_knowledge_review_queue_v5");
    expect(init.headers.authorization).toBe("Bearer user-token");
    expect(JSON.parse(init.body)).toEqual({ p_organisation_id: ORG });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Review documents");
    expect(text()).toContain("Low OCR confidence");
    expect(text()).not.toContain("user-token");
    // The client component gets the queue and nothing else, so no token can ride along as a prop.
    expect(clientProps).toHaveBeenCalled();
    for (const [props] of clientProps.mock.calls) {
      expect(props).toEqual({
        items: [
          {
            sourceVersionId: row.source_version_id,
            collectionName: "UAV reference",
            projectName: null,
            kind: "upload",
            filename: "synthetic.pdf",
            dataClass: "internal",
            createdAt: row.created_at,
            lowOcrConfidence: true,
            approved: false,
            mayDecide: true,
            passageCount: 1,
            excerpt: "Synthetic text.",
            earlierCopy: null,
            textMissing: null,
            contentMayBeMissing: false,
            includesHidden: false,
            authority: "unclassified",
            authorityChoices: ["unclassified", "field_note"],
          },
        ],
        hasMore: false,
      });
    }
  });

  it("tells a member who may not review so, and shows no queue", async () => {
    fetchMock.mockResolvedValue(Response.json({ code: "42501", message: "internal words" }, { status: 403 }));
    render(await DocumentReviewPage());
    expect(text()).toContain("do not have permission to review documents");
    expect(text()).not.toContain("Nothing is waiting");
    expect(text()).not.toContain("internal words");
  });

  it("does not show an outage as an empty queue", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));
    render(await DocumentReviewPage());
    expect(text()).toContain("temporarily unavailable");
    expect(text()).not.toContain("Nothing is waiting");
  });

  it("sends a signed-out visitor to sign in, and tells a blocked one why", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "x" });
    await expect(DocumentReviewPage()).rejects.toThrow("NEXT_REDIRECT:/login");
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "not_a_member", message: "No access here." });
    render(await DocumentReviewPage());
    expect(text()).toContain("No access here.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
