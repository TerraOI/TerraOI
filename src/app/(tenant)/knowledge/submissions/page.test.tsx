// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const readChatPageState = vi.fn();
const refresh = vi.fn();
const pageHeaders = new Headers({ "x-toi-routed-host": "company1.terraoi.app" });

vi.mock("next/headers", () => ({ headers: async () => pageHeaders }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
  useRouter: () => ({ refresh: () => refresh() }),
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
  earlier_outcome: null,
  earlier_at: null,
  earlier_collection_name: null,
  ...over,
});

const fetchMock = vi.fn();
const LIST_URL = "https://ref.example.test/rest/v1/rpc/list_knowledge_submissions_v2";
const NAMES_URL = "https://ref.example.test/rest/v1/rpc/knowledge_submission_names_v1";
/** Answers each scope's list read with what the test gives it, and the names read with `names`. */
function answer(
  replies: Record<"own" | "review", () => Response>,
  names: Record<"own" | "review", () => Response> = {
    own: () => Response.json([]),
    review: () => Response.json([]),
  },
) {
  fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
    const scope = JSON.parse(init.body).p_scope as "own" | "review";
    return url === NAMES_URL ? names[scope]() : replies[scope]();
  });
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
  refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("knowledge submissions page", () => {
  it("reads both lists as the signed-in user, for the organisation of the context", async () => {
    answer({ own: () => Response.json([row("own")]), review: () => Response.json([row("review")]) });
    render(await KnowledgeSubmissionsPage());

    expect(readChatPageState.mock.calls[0]![0]).toBe(pageHeaders);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const scopes = fetchMock.mock.calls.map(([url, init]) => {
      expect([LIST_URL, NAMES_URL]).toContain(url);
      expect(init.headers.authorization).toBe("Bearer user-token");
      const sent = JSON.parse(init.body);
      expect(sent.p_organisation_id).toBe(ORG);
      return sent.p_scope;
    });
    expect(scopes.sort()).toEqual(["own", "own", "review", "review"]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Knowledge submissions");
    expect(body()).toContain("own text");
    expect(body()).toContain("review text");
    expect(body()).not.toContain("user-token");
  });

  it("shows the names the names read returned for the review queue (#824)", async () => {
    const version = "c0000000-0000-4000-8000-000000000001";
    const hidden = "c0000000-0000-4000-8000-000000000002";
    const project = "b0000000-0000-4000-8000-000000000001";
    answer(
      {
        own: () => Response.json([]),
        review: () => Response.json([row("review", { project_id: project, cited_source_version_ids: [version, hidden] })]),
      },
      {
        own: () => Response.json([]),
        review: () =>
          Response.json([
            {
              submission_id: row("review").id,
              author_name: "Company1 Field",
              project_name: "Site A survey",
              cited_sources: [
                {
                  source_version_id: version,
                  readable: true,
                  source_title: "synthetic-manual.pdf",
                  source_kind: "upload",
                  version_number: 1,
                },
                {
                  source_version_id: hidden,
                  readable: false,
                  source_title: null,
                  source_kind: null,
                  version_number: null,
                },
              ],
            },
          ]),
      },
    );
    const { container } = render(await KnowledgeSubmissionsPage());
    expect(body()).toContain("Company1 Field");
    expect(body()).toContain("Site A survey");
    expect(body()).toContain("synthetic-manual.pdf");
    expect(body()).toContain("Source not available to you");
    expect(body()).not.toContain(`User id ${OTHER}`);
    expect(body()).not.toContain(`Project id ${project}`);
    expect(container.querySelector("a")).toBeNull();
    const namesCalls = fetchMock.mock.calls.filter(([url]) => url === NAMES_URL);
    expect(namesCalls).toHaveLength(2);
    for (const [, init] of namesCalls) {
      expect(JSON.parse(init.body).p_organisation_id).toBe(ORG);
      expect(init.headers.authorization).toBe("Bearer user-token");
    }
  });

  it("shows no cited title when the names read says the source is unreadable (#824)", async () => {
    const hidden = "c0000000-0000-4000-8000-000000000002";
    answer(
      {
        own: () => Response.json([]),
        review: () => Response.json([row("review", { cited_source_version_ids: [hidden] })]),
      },
      {
        own: () => Response.json([]),
        review: () =>
          Response.json([
            {
              submission_id: row("review").id,
              author_name: "Company1 Field",
              project_name: null,
              cited_sources: [
                {
                  source_version_id: hidden,
                  readable: false,
                  source_title: "synthetic-hidden.pdf",
                  source_kind: "upload",
                  version_number: 1,
                },
              ],
            },
          ]),
      },
    );
    render(await KnowledgeSubmissionsPage());
    expect(body()).toContain("review text");
    expect(body()).not.toContain("synthetic-hidden.pdf");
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

  it("keeps typed reasons and the last confirmation through an outage of the session read (B-I1)", async () => {
    const queue = [
      row("review"),
      row("review", { id: "a0000000-0000-4000-8000-000000000003", collection_name: "Other", proposed_text: "other text" }),
    ];
    answer({ own: () => Response.json([row("own")]), review: () => Response.json(queue) });
    const { rerender } = render(await KnowledgeSubmissionsPage());
    fireEvent.change(screen.getAllByLabelText("Reason")[1]!, { target: { value: "long careful reason" } });
    fetchMock.mockResolvedValueOnce(Response.json({ submissionId: queue[0]!.id }));
    fireEvent.click(screen.getAllByRole("button", { name: "Approve" })[0]!);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    const ready = await readChatPageState();
    const message = "The service is temporarily unavailable. Please try again.";
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "backend_failure", message });
    fetchMock.mockClear();
    rerender(await KnowledgeSubmissionsPage());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body()).toContain(message);
    expect(body()).toContain("Approved.");
    for (const hidden of ["own text", "review text", "other text"]) expect(body()).not.toContain(hidden);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(2);

    readChatPageState.mockResolvedValue(ready);
    answer({ own: () => Response.json([row("own")]), review: () => Response.json([queue[1]]) });
    rerender(await KnowledgeSubmissionsPage());
    expect(screen.getByLabelText<HTMLTextAreaElement>("Reason").value).toBe("long careful reason");
  });

  describe("client state belongs to one member of one organisation (B-n2)", () => {
    const outage = { kind: "blocked", reason: "backend_failure", message: "Unavailable." };
    const as = (userId: string, organisationId = ORG) => ({
      kind: "ready",
      context: { organisationId, userId },
      accessToken: "user-token",
    });
    const THIRD = "20000000-0000-4000-8000-000000000003";
    const ORG_B = "10000000-0000-4000-8000-000000000002";
    const kept = row("review", { id: "a0000000-0000-4000-8000-000000000003", collection_name: "Other" });

    /** Member A leaves a failed, typed reason on the second item, then approves the first. */
    async function memberA() {
      answer({ own: () => Response.json([]), review: () => Response.json([row("review"), kept]) });
      readChatPageState.mockResolvedValue(as(ME));
      const view = render(await KnowledgeSubmissionsPage());
      fireEvent.change(screen.getAllByLabelText("Reason")[1]!, { target: { value: "words of A" } });
      fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "backend_failure" } }, { status: 503 }));
      fireEvent.click(screen.getAllByRole("button", { name: "Reject" })[1]!);
      await screen.findByRole("alert");
      fetchMock.mockResolvedValueOnce(Response.json({ submissionId: row("review").id }));
      fireEvent.click(screen.getAllByRole("button", { name: "Approve" })[0]!);
      await waitFor(() => expect(body()).toContain("Approved."));
      return async (state: unknown) => {
        readChatPageState.mockResolvedValue(state);
        view.rerender(await KnowledgeSubmissionsPage());
      };
    }
    const reasons = () => screen.getAllByLabelText<HTMLTextAreaElement>("Reason").map((box) => box.value);
    function expectClean() {
      // Both items again: A's decision must not hide a row from B either.
      expect(reasons()).toEqual(["", ""]);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(body()).not.toContain("Approved.");
    }

    it.each([
      ["another member", as(THIRD)],
      ["another organisation", as(ME, ORG_B)],
    ])("starts clean for %s", async (_name, next) => {
      const show = await memberA();
      await show(next);
      expectClean();
    });

    it("keeps the state for the same member through an outage", async () => {
      const show = await memberA();
      await show(outage);
      await show(as(ME));
      expect(reasons()).toEqual(["words of A"]);
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(body()).toContain("Approved.");
    });

    it("starts clean for another member after an outage", async () => {
      const show = await memberA();
      await show(outage);
      await show(as(THIRD));
      expectClean();
    });

    it("does not put the member's id on the page or in the client props", async () => {
      answer({ own: () => Response.json([]), review: () => Response.json([]) });
      const tree = await KnowledgeSubmissionsPage();
      expect(JSON.stringify(tree)).not.toContain(ME);
      expect(JSON.stringify(tree)).not.toContain(ORG);
    });
  });

  it("drops all submission content when a re-read finds the membership has ended", async () => {
    answer({ own: () => Response.json([row("own")]), review: () => Response.json([row("review")]) });
    const { rerender } = render(await KnowledgeSubmissionsPage());
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "membership_not_active", message: "Ended." });
    rerender(await KnowledgeSubmissionsPage());
    expect(screen.getByRole("status").textContent).toBe("Ended.");
    expect(body()).not.toMatch(/own text|review text/);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows only the safe notice to a non-member", async () => {
    const message = "You do not have access to this workspace.";
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "not_a_member", message });
    render(await KnowledgeSubmissionsPage());
    expect(screen.getByRole("status").textContent).toBe(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
