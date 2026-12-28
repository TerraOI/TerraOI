// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { contextFor } from "@/platform/chat/chat-fixtures";
import { verifySessionCsrfToken } from "@/platform/identity/csrf";

import { ANSWER, approvedCaseRow, MARKED, markingCaseRow, NEXT_CASE_ID, RUN_ID } from "../../../marking-fixtures";
import { CASE_ID, ORG, REVIEWER, VERSION_ID } from "../../../review-fixtures";

const SECRET = "synthetic-signing-secret-0123456789abcdef";
const SESSION_COOKIE = `__Host-toi_session=${"a".repeat(43)}`;
const readChatPageState = vi.fn();
const refresh = vi.fn();
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: SESSION_COOKIE }) }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
  useRouter: () => ({ refresh }),
}));
vi.mock("@/platform/chat/adapters", async () => ({
  ...(await vi.importActual<typeof import("@/platform/chat/adapters")>("@/platform/chat/adapters")),
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
  chatEnv: () => ({
    SUPABASE_URL: "https://project.supabase.test",
    SUPABASE_ANON_KEY: "synthetic-publishable-key",
    IDENTITY_SESSION_KEY: SECRET,
  }),
}));

import MarkAnswerPage from "./page";

const HIDDEN = "This answer cannot be shown to you, so you cannot mark it.";
const COUNT = "Unsupported normative claims";
const fetchMock = vi.fn();
/** What each read returns; a test replaces the ones it is about. */
let rows: Record<string, unknown>;
const answerPage = () => MarkAnswerPage({ params: Promise.resolve({ runId: RUN_ID, caseId: CASE_ID }) });
const posts = () =>
  fetchMock.mock.calls.filter(([url]) => url === "/evals/mark").map(([, init]) => JSON.parse(String((init as RequestInit).body)));

beforeEach(() => {
  rows = {
    list_eval_marking_cases_v1: [markingCaseRow(), markingCaseRow({ case_id: NEXT_CASE_ID, case_key: "UAV-E013", ...MARKED })],
    get_eval_case_review_v2: [approvedCaseRow()],
    get_eval_answer_v1: [{ answer: ANSWER, data_class: "client_confidential" }],
  };
  fetchMock.mockImplementation(async (url: string) =>
    Response.json(url === "/evals/mark" ? { ok: true } : (rows[url.split("/rpc/")[1] ?? ""] ?? [])),
  );
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({ kind: "ready", context: contextFor({ userId: REVIEWER }), accessToken: "synthetic-access-token" });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  readChatPageState.mockReset();
  refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("reading and marking one answer", () => {
  it("shows the question, the expected points and the whole answer with its citations, as text", async () => {
    const { container } = render(await answerPage());
    for (const text of [
      "Synthetic: how many passes were flown over grid four?",
      "Two passes.",
      "Synthetic summary: two passes.",
      "Synthetic: fly <b>two</b> passes.",
      "Requirement",
      "Synthetic limitation.",
      "Synthetic unknown.",
      "Synthetic conflict.",
      "Synthetic truncation.",
      "“Synthetic passage four.”",
      VERSION_ID,
      "1 of 2 answers still need a mark",
    ]) {
      expect(container.textContent).toContain(text);
    }
    expect(container.querySelector("b")).toBeNull();
  });

  it("says beside a citation that it comes from a saved answer (ADR-0030)", async () => {
    const { container, unmount } = render(await answerPage());
    expect(container.textContent).not.toContain("Saved answer");
    unmount();
    const claim = ANSWER.claims[0]!;
    const saved = { ...ANSWER, claims: [{ ...claim, evidence: claim.evidence.map((ref) => ({ ...ref, savedAnswer: true })) }] };
    rows.get_eval_answer_v1 = [{ answer: saved, data_class: "client_confidential" }];
    render(await answerPage());
    expect(screen.getByText(/Saved answer, reviewed by a colleague/).closest("blockquote")?.textContent).toContain("Synthetic passage four.");
  });

  it("saves correct or not correct with the claim count, then says so and reads the page again", async () => {
    render(await answerPage());
    fireEvent.click(screen.getByLabelText("Not correct"));
    fireEvent.change(screen.getByLabelText(COUNT), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save mark" }));
    await waitFor(() => expect(screen.getByText("Mark saved.")).toBeTruthy());
    const [body] = posts();
    expect(body).toEqual({ csrfToken: expect.any(String), runId: RUN_ID, caseId: CASE_ID, correct: false, unsupportedClaims: 2 });
    const now = Math.floor(Date.now() / 1000);
    expect(
      await verifySessionCsrfToken({ token: body.csrfToken, host: contextFor().host, secret: SECRET, now, cookieHeader: SESSION_COOKIE }),
    ).toMatchObject({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks only for the claim count when the case should not be answered", async () => {
    rows.list_eval_marking_cases_v1 = [markingCaseRow({ case_type: "must_refuse" })];
    render(await answerPage());
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.change(screen.getByLabelText(COUNT), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save mark" }));
    await waitFor(() => expect(posts()).toEqual([expect.objectContaining({ correct: null, unsupportedClaims: 0 })]));
  });

  it("sends nothing until both are given, and moves focus to the first that is missing", async () => {
    render(await answerPage());
    const save = screen.getByRole("button", { name: "Save mark" });
    const count = screen.getByLabelText(COUNT);
    fireEvent.click(save);
    expect(document.activeElement).toBe(screen.getByLabelText("Correct"));
    expect(screen.getByRole("alert").textContent).toMatch(/correct or not/);
    fireEvent.click(screen.getByLabelText("Correct"));
    for (const value of ["", "-1", "1.5", "1000"]) {
      fireEvent.change(count, { target: { value } });
      fireEvent.click(save);
      expect(document.activeElement).toBe(count);
      expect(count.getAttribute("aria-invalid")).toBe("true");
      expect(count.getAttribute("aria-describedby")).toContain(screen.getByRole("alert").id);
    }
    expect(posts()).toEqual([]);
  });

  it("shows the saved mark after a reload, whose it is, and the next answer to mark", async () => {
    rows.list_eval_marking_cases_v1 = [markingCaseRow(MARKED), markingCaseRow({ case_id: NEXT_CASE_ID, case_key: "UAV-E013" })];
    const { container } = render(await answerPage());
    expect(container.textContent).toContain("Not correct, 2 unsupported claims, by you, 2026-12-26 02:00 UTC");
    expect(screen.getByRole("link", { name: /next answer/i }).getAttribute("href")).toBe(`/evals/marking/${RUN_ID}/${NEXT_CASE_ID}`);
  });

  it("shows one fixed sentence for an answer that cannot be read, and offers no mark", async () => {
    rows.get_eval_answer_v1 = [];
    const { container } = render(await answerPage());
    expect(screen.getByText(HIDDEN)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.textContent).not.toMatch(/revoked|expired|published|permission/i);
  });

  it("never puts a case that changed since the run beside the older answer, also when it changes meanwhile (#674)", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const rpc = url.split("/rpc/")[1] ?? "";
      const reply = Response.json(rows[rpc]);
      // The list leaves out a case that was edited or approved again after the run. So it is read last.
      if (rpc === "get_eval_case_review_v2") rows.list_eval_marking_cases_v1 = [];
      return reply;
    });
    const { container } = render(await answerPage());
    expect(screen.getByRole("status").textContent).toMatch(/not available/);
    expect(container.textContent).not.toContain(ANSWER.summary);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["the refusal's own message", () => Response.json({ ok: false, message: "Synthetic refusal." }, { status: 403 }), /Synthetic refusal\./],
    ["that the mark is unconfirmed when the reply is not JSON", () => new Response("<html>", { status: 502 }), /could not be confirmed/],
  ])("shows %s and does not claim success", async (_label, reply, message) => {
    render(await answerPage());
    fetchMock.mockImplementation(async () => reply());
    fireEvent.click(screen.getByLabelText("Correct"));
    fireEvent.change(screen.getByLabelText(COUNT), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save mark" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(message));
    expect(screen.queryByText("Mark saved.")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("asks only with the tenant of the session, and sends a signed-out visitor to sign in", async () => {
    await answerPage();
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toHaveLength(3);
    for (const body of bodies) expect(body.p_organisation_id).toBe(ORG);
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "" });
    await expect(answerPage()).rejects.toThrow(/NEXT_REDIRECT/);
  });

  it("shows a suspended member the safe message and reads nothing", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "membership_not_active", message: "Synthetic: your access has ended." });
    render(await answerPage());
    expect(screen.getByRole("status").textContent).toBe("Synthetic: your access has ended.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
