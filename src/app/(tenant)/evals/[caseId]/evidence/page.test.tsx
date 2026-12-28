// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextFor } from "@/platform/chat/chat-fixtures";
import { verifySessionCsrfToken } from "@/platform/identity/csrf";

import { AUTHOR, CASE_ID, EARLIER_APPROVAL, ORG, REVIEWER, VERSION_ID, detailRow } from "../../review-fixtures";

const SECRET = "synthetic-signing-secret-0123456789abcdef";
const SESSION_COOKIE = `__Host-toi_session=${"a".repeat(43)}`;
const readChatPageState = vi.fn();
const chatEnv = vi.fn();
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: SESSION_COOKIE }) }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
}));
vi.mock("@/platform/chat/adapters", async () => ({
  ...(await vi.importActual<typeof import("@/platform/chat/adapters")>("@/platform/chat/adapters")),
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
  chatEnv: () => chatEnv(),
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
  chatEnv.mockReturnValue({
    SUPABASE_URL: "https://project.supabase.test",
    SUPABASE_ANON_KEY: "synthetic-publishable-key",
    IDENTITY_SESSION_KEY: SECRET,
  });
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

  it("approves with a token for this session", async () => {
    await show(detailRow());
    const place = { page: 1, section: null, table: null, dataClass: "internal" };
    const chunkId = "81000000-0000-4000-8000-000000000004";
    const answers = [
      { hits: [{ sourceVersionId: VERSION_ID, chunkId, excerpt: "Two.", byFileName: false, ...place }], more: false, narrowed: true },
      { fileName: null, versionNumber: 1, passages: [{ chunkId, chunkIndex: 0, text: "Two.", ...place }], nextIndex: null },
      { ok: true },
    ];
    for (const answer of answers) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(answer)));
    fireEvent.change(screen.getByLabelText("Words to look for"), { target: { value: "two" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Open/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Use the whole passage/ }));
    fireEvent.click(screen.getByRole("button", { name: "Approve with these quotes" }));
    await screen.findByRole("heading", { name: "Case approved" });
    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    const { csrfToken } = JSON.parse(String(init.body)) as { csrfToken: string };
    const now = Math.floor(Date.now() / 1000);
    const check = { token: csrfToken, host: "company1.terraoi.app", secret: SECRET, now, cookieHeader: SESSION_COOKIE };
    expect(await verifySessionCsrfToken(check)).toEqual({ ok: true });
  });

  it("says that the service is unavailable when it has no signing key", async () => {
    chatEnv.mockReturnValue({ SUPABASE_URL: "https://project.supabase.test", SUPABASE_ANON_KEY: "synthetic-publishable-key" });
    await show(detailRow());
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/);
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
