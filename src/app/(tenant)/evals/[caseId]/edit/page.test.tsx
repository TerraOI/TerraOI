// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextFor } from "@/platform/chat/chat-fixtures";
import { verifySessionCsrfToken } from "@/platform/identity/csrf";

import { AUTHOR, CASE_ID, EARLIER_APPROVAL, REVIEWER, detailRow } from "../../review-fixtures";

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

import EditPage from "./page";

const fetchMock = vi.fn();
const show = async (row: unknown) => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify(row === null ? [] : [row])));
  render(await EditPage({ params: Promise.resolve({ caseId: CASE_ID }) }));
};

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

describe("/evals/[caseId]/edit", () => {
  const APPROVED = { ...EARLIER_APPROVAL, status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00" };

  it("fills the form from the case and posts with a valid CSRF token and the revision it read", async () => {
    await show(detailRow());
    expect(screen.getByLabelText<HTMLTextAreaElement>("Question").value).toMatch(/how many passes/);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Answer point 1").value).toBe("Two passes.");
    expect(screen.getByLabelText<HTMLInputElement>("source fact").checked).toBe(true);
    expect(screen.getByLabelText<HTMLSelectElement>("Expected answer status").value).toBe("answered");
    expect(screen.getByText(/removes its evidence/)).toBeTruthy();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })));
    fireEvent.change(screen.getByLabelText("Question"), { target: { value: "Synthetic?" } });
    fireEvent.click(screen.getByRole("button", { name: "Save the edit" }));
    await screen.findByRole("heading", { name: "Edit saved" });
    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    const { csrfToken, ...sent } = JSON.parse(String(init.body)) as Record<string, string>;
    expect(sent).toEqual({ caseId: CASE_ID, revision: 3, decision: "edit", edits: { question: "Synthetic?" } });
    const check = { token: csrfToken, host: "company1.terraoi.app", secret: SECRET, now: Math.floor(Date.now() / 1000), cookieHeader: SESSION_COOKIE };
    expect(await verifySessionCsrfToken(check)).toEqual({ ok: true });
  });

  it.each([
    ["an approved case", APPROVED],
    ["a case whose source was replaced", { source_state: "superseded", ...EARLIER_APPROVAL }],
    ["a pilot case", { origin: "pilot", payload: { rating: "incorrect" } }],
  ])("opens for %s", async (_what, overrides) => {
    await show(detailRow(overrides));
    expect(screen.getByRole("heading", { name: "Edit the case" })).toBeTruthy();
  });

  it.each([
    ["the reviewer's own draft", { created_by: REVIEWER }, /You drafted this case/],
    ["a rejected case", { ...EARLIER_APPROVAL, last_review_decision: "reject" }, /rejection is final/],
    ["a revoked source", { source_state: "revoked" }, /was revoked/],
  ])("says why %s cannot be edited", async (_what, overrides, why) => {
    await show(detailRow(overrides));
    expect(document.body.textContent).toMatch(why);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("gives no reason for a case that cannot be read", async () => {
    await show(null);
    expect(document.body.textContent).toMatch(/This case is not available/);
  });

  it("sends a visitor without a session to the sign-in page", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "x" });
    await expect(show(detailRow())).rejects.toThrow("NEXT_REDIRECT:/login");
  });
});
