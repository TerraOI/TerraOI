// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { contextFor } from "@/platform/chat/chat-fixtures";

import { MARKED, markingCaseRow, NEXT_CASE_ID, RUN_ID, RUN_ROW } from "../marking-fixtures";
import { CASE_ID, ORG, REVIEWER } from "../review-fixtures";

const readChatPageState = vi.fn();
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
}));
vi.mock("@/platform/chat/adapters", async () => ({
  ...(await vi.importActual<typeof import("@/platform/chat/adapters")>("@/platform/chat/adapters")),
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
  chatEnv: () => ({
    SUPABASE_URL: "https://project.supabase.test",
    SUPABASE_ANON_KEY: "synthetic-publishable-key",
  }),
}));

import MarkRunPage from "./[runId]/page";
import MarkingRunsPage from "./page";

const fetchMock = vi.fn();
/** What each read returns; a test replaces the ones it is about. */
let rows: Record<string, unknown>;
const runPage = () => MarkRunPage({ params: Promise.resolve({ runId: RUN_ID }) });

beforeEach(() => {
  rows = {
    list_eval_marking_runs_v1: [RUN_ROW],
    list_eval_marking_cases_v1: [markingCaseRow(), markingCaseRow({ case_id: NEXT_CASE_ID, case_key: "UAV-E013", ...MARKED })],
  };
  fetchMock.mockImplementation(async (url: string) =>
    Response.json(rows[url.split("/rpc/")[1] ?? ""] ?? []),
  );
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({ kind: "ready", context: contextFor({ userId: REVIEWER }), accessToken: "synthetic-access-token" });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  readChatPageState.mockReset();
  vi.unstubAllGlobals();
});

describe("choosing a run and a case", () => {
  it("lists the finished runs with how many answers still need a mark", async () => {
    render(await MarkingRunsPage());
    const link = screen.getByRole("link", { name: /uav-expert 1\.0\.0/ });
    expect(link.getAttribute("href")).toBe(`/evals/marking/${RUN_ID}`);
    expect(link.closest("li")?.textContent).toContain("3 of 40 answers still need a mark");
  });

  it("lists the cases of a run, says which are marked and how many are missing", async () => {
    const { container } = render(await runPage());
    expect(container.textContent).toContain("1 of 2 answers still need a mark");
    const items = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(items[0]).toMatch(/UAV-E012.*Needs a mark/);
    expect(items[1]).toMatch(/UAV-E013.*Marked/);
    expect(screen.getByRole("link", { name: /UAV-E012/ }).getAttribute("href")).toBe(`/evals/marking/${RUN_ID}/${CASE_ID}`);
  });

  it("gives one notice when a run has no case for this member, whatever the reason", async () => {
    rows = {};
    render(await runPage());
    expect(screen.getByRole("status").textContent).toMatch(/not available/);
    cleanup();
    render(await MarkingRunsPage());
    expect(screen.getByRole("status").textContent).toMatch(/No runs to show/);
  });

  it("asks only with the tenant of the session, and sends a signed-out visitor to sign in", async () => {
    await MarkingRunsPage();
    await runPage();
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body.p_organisation_id).toBe(ORG);
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "" });
    for (const page of [MarkingRunsPage, runPage]) await expect(page()).rejects.toThrow(/NEXT_REDIRECT/);
  });

  it("shows a suspended member the safe message and reads nothing", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "membership_not_active", message: "Synthetic: your access has ended." });
    for (const page of [MarkingRunsPage, runPage]) {
      render(await page());
      expect(screen.getByRole("status").textContent).toBe("Synthetic: your access has ended.");
      cleanup();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
