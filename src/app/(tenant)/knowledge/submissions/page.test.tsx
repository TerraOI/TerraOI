// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const readChatPageState = vi.fn();
const pageHeaders = new Headers({ "x-toi-routed-host": "company1.terraoi.app" });

vi.mock("next/headers", () => ({ headers: async () => pageHeaders }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("@/platform/chat/adapters", () => ({
  chatEnv: () => ({ SUPABASE_URL: "https://ref.example.test", SUPABASE_ANON_KEY: "sb_publishable_test" }),
  chatPostgrestBase: (env: { SUPABASE_URL: string }) => `${env.SUPABASE_URL}/rest/v1`,
  DEV_HOST_OPTIONS: {},
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
}));

import KnowledgeSubmissionsPage from "./page";

const ORG = "10000000-0000-4000-8000-000000000001";
const ME = "20000000-0000-4000-8000-000000000001";
const OTHER = "20000000-0000-4000-8000-000000000002";
const row = (scope: string, over: Record<string, unknown> = {}) => ({
  id: scope === "own" ? "a0000000-0000-4000-8000-000000000001" : "a0000000-0000-4000-8000-000000000002",
  collection_id: "e0000000-0000-4000-8000-000000000001",
  collection_name: scope === "own" ? "My collection" : "Queue collection",
  project_id: null,
  kind: "note",
  proposed_text: `${scope} text`,
  data_class: "internal",
  state: "submitted",
  cited_source_version_ids: [],
  author_user_id: scope === "own" ? null : OTHER,
  created_at: "2026-12-04T09:30:00+00:00",
  review_reason: null,
  has_more: false,
  ...over,
});

const fetchMock = vi.fn();
/** Answers each scope's read with what the test gives it. */
function answer(replies: Record<"own" | "review", () => Response>) {
  fetchMock.mockImplementation(async (_url: string, init: { body: string }) =>
    replies[JSON.parse(init.body).p_scope as "own" | "review"](),
  );
}
const body = () => document.body.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({
    kind: "ready",
    context: { organisationId: ORG, userId: ME },
    accessToken: "user-token",
  });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  readChatPageState.mockReset();
  vi.unstubAllGlobals();
});

describe("knowledge submissions page", () => {
  it("reads both lists as the signed-in user, for the organisation of the context", async () => {
    answer({ own: () => Response.json([row("own")]), review: () => Response.json([row("review")]) });
    render(await KnowledgeSubmissionsPage());

    expect(readChatPageState.mock.calls[0]![0]).toBe(pageHeaders);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const scopes = fetchMock.mock.calls.map(([url, init]) => {
      expect(url).toBe("https://ref.example.test/rest/v1/rpc/list_knowledge_submissions_v1");
      expect(init.headers.authorization).toBe("Bearer user-token");
      const sent = JSON.parse(init.body);
      expect(sent.p_organisation_id).toBe(ORG);
      return sent.p_scope;
    });
    expect(scopes.sort()).toEqual(["own", "review"]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Knowledge submissions");
    expect(body()).toContain("own text");
    expect(body()).toContain("review text");
    expect(body()).not.toContain("user-token");
  });

  it("never shows the caller's own item in the queue, even if the read returned it", async () => {
    answer({
      own: () => Response.json([]),
      review: () => Response.json([row("review", { author_user_id: ME })]),
    });
    render(await KnowledgeSubmissionsPage());
    expect(body()).not.toContain("review text");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("keeps one list when the other fails", async () => {
    answer({ own: () => Response.json([row("own")]), review: () => new Response("", { status: 503 }) });
    render(await KnowledgeSubmissionsPage());
    expect(body()).toContain("own text");
    expect(body()).toMatch(/temporarily unavailable/);
    expect(body()).not.toMatch(/Nothing is waiting/);
  });

  it("sends a signed-out visitor to /login and reads nothing", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "Please sign in." });
    await expect(KnowledgeSubmissionsPage()).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows only the safe notice to a non-member", async () => {
    const message = "You do not have access to this workspace.";
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "not_a_member", message });
    render(await KnowledgeSubmissionsPage());
    expect(screen.getByRole("status").textContent).toBe(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
