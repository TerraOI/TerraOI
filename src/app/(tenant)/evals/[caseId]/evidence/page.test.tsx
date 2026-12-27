// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextFor } from "@/platform/chat/chat-fixtures";

import { AUTHOR, CASE_ID, EARLIER_APPROVAL, ORG, REVIEWER, detailRow } from "../../review-fixtures";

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
  chatEnv: () => ({ SUPABASE_URL: "https://project.supabase.test", SUPABASE_ANON_KEY: "synthetic-publishable-key" }),
}));

import EvidencePage from "./page";

const fetchMock = vi.fn();
const show = async (row: unknown) => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify(row === null ? [] : [row])));
  render(await EvidencePage({ params: Promise.resolve({ caseId: CASE_ID }) }));
};
const withPayload = (payload: Record<string, unknown>) => ({ payload: { ...detailRow().payload, ...payload } });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({
    kind: "ready",
    context: contextFor({ userId: REVIEWER }),
    accessToken: "synthetic-access-token",
  });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  readChatPageState.mockReset();
  vi.unstubAllGlobals();
});

describe("/evals/[caseId]/evidence", () => {
  it("shows the picker for a case this reviewer may read, read under the host's organisation", async () => {
    await show(detailRow());
    expect(screen.getByRole("heading", { name: "Choose evidence" })).toBeTruthy();
    expect(screen.getByText("Two passes.")).toBeTruthy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/rpc\/get_eval_case_review_v1$/);
    expect(JSON.parse(String(init.body))).toEqual({ p_organisation_id: ORG, p_case_id: CASE_ID });
  });

  it.each([
    ["was replaced", { source_state: "superseded", ...EARLIER_APPROVAL }],
    ["has evidence that no longer holds", { source_state: "evidence_outdated", ...EARLIER_APPROVAL }],
  ])("also for a case whose source %s: that is its way back", async (_what, overrides) => {
    await show(detailRow(overrides));
    expect(screen.getByRole("heading", { name: "Choose evidence" })).toBeTruthy();
  });

  it.each([
    ["the reviewer's own draft", { created_by: REVIEWER }, /You drafted this case/],
    ["a decided case", { status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00", ...EARLIER_APPROVAL }, /already has a decision/],
    ["a revoked source", { source_state: "revoked" }, /was revoked/],
    ["a pilot case", { origin: "pilot" }, /pilot feedback/],
    ["a case to refuse", { case_type: "must_refuse" }, /expects no answer/],
    ["a case out of scope", { case_type: "out_of_scope" }, /expects no answer/],
    ["a case that expects a refusal", withPayload({ expectedAnswerStatus: "refused" }), /expects no answer/],
    ["a case that expects an outage", withPayload({ expectedAnswerStatus: "unavailable" }), /expects no answer/],
  ])("says why %s takes no evidence", async (_what, overrides, message) => {
    await show(detailRow(overrides));
    expect(screen.getByRole("status").textContent).toMatch(message);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("gives an unknown and a withheld case one answer", async () => {
    await show(null);
    expect(screen.getByRole("status").textContent).toMatch(/not available/);
  });

  it("sends a visitor without a session to sign in", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "x" });
    await expect(EvidencePage({ params: Promise.resolve({ caseId: CASE_ID }) })).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
