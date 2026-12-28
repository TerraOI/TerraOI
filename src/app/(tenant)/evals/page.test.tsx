// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { contextFor } from "@/platform/chat/chat-fixtures";
import { verifySessionCsrfToken } from "@/platform/identity/csrf";

import {
  AUTHOR,
  CASE_ID,
  EARLIER_APPROVAL,
  EVIDENCE,
  NEW_VERSION_ID,
  NO_CITATION,
  ORG,
  REFUSAL,
  REVIEWER,
  VERSION_ID,
  currentSourceRow,
  detailRow,
  listRow,
} from "./review-fixtures";

const SECRET = "synthetic-signing-secret-0123456789abcdef";
const readChatPageState = vi.fn();
const SESSION_COOKIE = `__Host-toi_session=${"a".repeat(43)}`;
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: SESSION_COOKIE }) }));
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
    IDENTITY_SESSION_KEY: SECRET,
  }),
}));

import EvalCasePage from "./[caseId]/page";
import EvalCasesPage from "./page";

const fetchMock = vi.fn();
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const casePage = async (caseId = CASE_ID) => EvalCasePage({ params: Promise.resolve({ caseId }) });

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

describe("/evals", () => {
  it("lists only what the read returned, with data class and origin, pilot drafts included (#102)", async () => {
    const pilot = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    fetchMock.mockResolvedValue(
      reply([listRow(), listRow({ id: pilot, case_key: "PILOT-1", origin: "pilot", question: "Pilot <b>question</b>" })]),
    );
    render(await EvalCasesPage());

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://project.supabase.test/rest/v1/rpc/list_eval_cases_v1");
    expect(JSON.parse(String(init.body))).toEqual({ p_status: null, p_organisation_id: ORG });
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/evals/marking", `/evals/${CASE_ID}`, `/evals/${pilot}`]);
    const row = links[2]?.closest("li");
    expect(row?.textContent).toContain("Pilot <b>question</b>");
    expect(row?.textContent).toContain("Pilot feedback");
    expect(row?.textContent).toContain("Client confidential");
  });

  it.each([
    ["none", "No source version named"],
    ["current", "Source is current"],
    ["superseded", "Source replaced by a newer version"],
    ["revoked", "Source revoked"],
    ["evidence_outdated", "Data class or evidence does not fit now"],
  ])("shows source state %s in plain words, on the list and on the case", async (source_state, label) => {
    fetchMock.mockResolvedValue(reply([listRow({ source_state })]));
    render(await EvalCasesPage());
    expect(screen.getByText(label).closest("li")?.textContent).toContain("UAV-E012");
    cleanup();
    fetchMock.mockResolvedValue(reply([detailRow({ source_state })]));
    render(await casePage());
    expect(screen.getByText(label)).toBeTruthy();
  });

  it("marks the member's own drafts, which they cannot decide", async () => {
    const own = listRow({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", case_key: "UAV-E013", created_by: REVIEWER });
    fetchMock.mockResolvedValue(reply([listRow(), own]));
    render(await EvalCasesPage());
    const marked = screen.getAllByText("Drafted by you").map((badge) => badge.closest("li")?.textContent);
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain("UAV-E013");
  });

  // The menu links here for every member (#1089). Without evals.review the read returns no row (pgTAP 090: 28).
  it("tells a member without the permission so, and shows them no case", async () => {
    fetchMock.mockResolvedValue(reply([]));
    render(await EvalCasesPage());
    expect(screen.getByRole("status").textContent).toBe(
      "No cases to show. Either none are waiting, or you do not have permission to review them.",
    );
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows an outage as an outage, a blocked member the safe message, and sends a visitor to sign in", async () => {
    fetchMock.mockResolvedValue(reply({ message: "boom" }, 500));
    render(await EvalCasesPage());
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/);
    cleanup();

    fetchMock.mockClear();
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "membership_not_active", message: "Access ended." });
    render(await EvalCasesPage());
    expect(screen.getByRole("status").textContent).toBe("Access ended.");

    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "Sign in." });
    await expect(EvalCasesPage()).rejects.toThrow("NEXT_REDIRECT:/login");
    await expect(casePage()).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("/evals/[caseId]", () => {
  it("shows the case and posts an approval with a valid CSRF token and no reviewer", async () => {
    fetchMock.mockResolvedValueOnce(reply([detailRow(NO_CITATION)])).mockResolvedValueOnce(reply({ ok: true }));
    render(await casePage());
    const text = document.body.textContent ?? "";
    for (const shown of ["how many passes", "Two passes.", VERSION_ID, "SYNTH-UAV-0002 page:1", "answerable", "answered"]) {
      expect(text).toContain(shown);
    }
    expect(text).toContain("Agent drafted");
    expect(text).toContain("Client confidential");
    expect(text).toContain("Not reviewed yet");
    // The detail page names the case the way the list and the export do.
    expect(text).toContain("UAV-E012");
    expect(text).toContain("uav-expert");

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Approved."));
    expect(document.body.textContent).not.toContain("Not reviewed yet");
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/evals/decide");
    const { csrfToken, ...sent } = JSON.parse(String(init.body)) as Record<string, string>;
    expect(sent).toEqual({ caseId: CASE_ID, revision: 3, decision: "approve" });
    const now = Math.floor(Date.now() / 1000);
    const check = { token: csrfToken, host: "company1.terraoi.app", secret: SECRET, now, cookieHeader: SESSION_COOKIE };
    expect(await verifySessionCsrfToken(check)).toEqual({ ok: true });
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["a draft", {}, true],
    ["an approved case, which takes no other decision", { ...EARLIER_APPROVAL, status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00" }, true],
    ["a rejected case", { ...EARLIER_APPROVAL, last_review_decision: "reject" }, false],
    ["the reviewer's own draft", { created_by: REVIEWER }, false],
    ["a revoked source", { source_state: "revoked" }, false],
  ])("offers the edit page for %s: %s (#674)", async (_what, overrides, offered) => {
    fetchMock.mockResolvedValue(reply([detailRow(overrides)]));
    render(await casePage());
    const link = screen.queryByRole("link", { name: "Edit the case" });
    expect(link?.getAttribute("href") ?? null).toBe(offered ? `/evals/${CASE_ID}/edit` : null);
  });

  it("says who edited the case last and which parts changed", async () => {
    const edits = { changes: { question: { old: "Old", new: "New" }, citationRequired: { old: true, new: false } }, replacedEvidence: [] };
    fetchMock.mockResolvedValue(reply([detailRow({ ...NO_CITATION, ...EARLIER_APPROVAL, last_review_decision: "edit", last_review_edits: edits })]));
    render(await casePage());
    expect(document.body.textContent).toContain("Edited by another reviewer");
    expect(document.body.textContent).toContain("Changed: question, whether a citation is required.");
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("shows a pilot draft's rating and correction as text, never as markup", async () => {
    const correction = '<img src=x onerror="alert(1)"> Use the revised limit';
    const payload = { rating: "suggest_correction", correction };
    fetchMock.mockResolvedValue(reply([detailRow({ origin: "pilot", payload, expected_source_version_ids: [] })]));
    const { container } = render(await casePage());
    expect(container.textContent).toContain(correction);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Pilot feedback");
  });

  it("shows a case whose stored content is not recognised as its own state, not as an outage", async () => {
    fetchMock.mockResolvedValue(reply([detailRow({ payload: { hiddenNote: "synthetic-stored-text" } })]));
    render(await casePage());
    const notice = screen.getByRole("status").textContent;
    expect(notice).toContain("not in the expected format");
    // A pilot draft is unique to its rated answer, so "draft it again" would be wrong advice for it.
    expect(notice).toContain("administrator");
    expect(notice).not.toContain("drafted again");
    expect(document.body.textContent).not.toMatch(/temporarily unavailable|not available|synthetic-stored-text/i);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows bound evidence with its quote as plain text", async () => {
    const quoted = { ...EVIDENCE, quotedText: "<i>Synthetic</i> quote" };
    fetchMock.mockResolvedValue(reply([detailRow({ payload: { expectedEvidence: [quoted, EVIDENCE] } })]));
    const { container } = render(await casePage());
    expect(screen.getByText("<i>Synthetic</i> quote")).toBeTruthy();
    expect(container.querySelector("i")).toBeNull();
    expect(container.textContent).toContain("chunk chunk-4, characters 0 to 9");
  });

  it("keeps each source version with its own locator when the id list is in another order", async () => {
    const first = "bbbbbbbb-0000-4000-8000-000000000001";
    const second = "aaaaaaaa-0000-4000-8000-000000000002";
    const expectedSource = `Flight manual p.4 sourceVersionId:${first}; Site survey p.9 sourceVersionId:${second}`;
    const expectedEvidence = [
      { ...EVIDENCE, sourceVersionId: first, chunkId: "manual-chunk", quotedText: "Manual quote" },
      { ...EVIDENCE, sourceVersionId: second, chunkId: "survey-chunk", quotedText: "Survey quote" },
    ];
    const row = { payload: { ...detailRow().payload, expectedSource, expectedEvidence }, expected_source_version_ids: [second, first] };
    fetchMock.mockResolvedValue(reply([detailRow(row)]));
    render(await casePage());
    expect(screen.getByText(expectedSource)).toBeTruthy();
    const line = (quote: string) => screen.getByText(quote).closest("li")?.textContent ?? "";
    expect(line("Manual quote")).toContain(`${first}, chunk manual-chunk`);
    expect(line("Manual quote")).not.toContain(second);
    expect(line("Survey quote")).toContain(`${second}, chunk survey-chunk`);
    expect(document.body.textContent).not.toContain(`${second}, ${first}`);
  });

  it("sends the reviewer of a case that needs evidence to the page where it is chosen (#674)", async () => {
    fetchMock.mockResolvedValue(reply([detailRow({ payload: { ...detailRow().payload, expectedEvidence: [] } })]));
    render(await casePage());
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    const notice = screen.getByText(/approved together with/).textContent;
    expect(notice).not.toMatch(/reject|yet/i);
    expect(screen.getByRole("link", { name: "Choose evidence" }).getAttribute("href")).toBe(`/evals/${CASE_ID}/evidence`);
  });

  it.each<[string, Record<string, unknown>]>([
    ["the reviewer's own draft", { created_by: REVIEWER }],
    ["a decided case", { ...EARLIER_APPROVAL, status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00" }],
    ["a revoked source", { source_state: "revoked" }],
    ["a pilot case", { origin: "pilot", payload: { rating: "incorrect" } }],
    ["a case to refuse", { payload: { ...NO_CITATION.payload, expectedAnswerStatus: "refused", expectedRefusalKey: "no_evidence" } }],
  ])("offers no evidence page for %s", async (_what, overrides) => {
    fetchMock.mockResolvedValue(reply([detailRow(overrides)]));
    render(await casePage());
    expect(screen.queryByRole("link", { name: "Choose evidence" })).toBeNull();
  });

  it("offers evidence beside the plain approval when a case needs none, and not after the decision", async () => {
    fetchMock.mockResolvedValueOnce(reply([detailRow(NO_CITATION)])).mockResolvedValueOnce(reply({ ok: true }));
    render(await casePage());
    expect(screen.getByRole("link", { name: "Choose evidence" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Approved."));
    expect(screen.queryByRole("link", { name: "Choose evidence" })).toBeNull();
  });

  it.each([
    ["agent_drafted", "current", true],
    ["pilot", "current", true],
    ["agent_drafted", "revoked", false],
  ])("says that a rejection is final, and points to the edit where there is one: %s, %s", async (origin, source_state, edit) => {
    fetchMock.mockResolvedValue(reply([detailRow({ origin, source_state })]));
    render(await casePage());
    const reason = screen.getByLabelText("Reason for rejecting");
    const hint = document.getElementById(reason.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(hint).toMatch(/rejection is final/i);
    expect(/edit it instead/.test(hint ?? "")).toBe(edit);
  });

  it.each([
    ["question", "Another question", "Question in the case content"],
    ["caseType", "must_refuse", "Case type in the case content"],
    ["dataClass", "internal", "Data class in the case content"],
    ["expertKey", "gpr-expert", "Expert in the case content"],
    ["caseId", "UAV-E999", "Case key in the case content"],
    ["origin", "expert_written", "Origin in the case content"],
    ["status", "approved", "Status in the case content"],
    ["approvedBy", "synthetic-approver", "Approver in the case content"],
    ["approvedAt", "2026-12-01T10:00:00Z", "Approval time in the case content"],
    ["draftedBy", "synthetic drafter", "Drafted by"],
    ["draftedOn", "2026-12-01", "Drafted on"],
  ])("shows a stored %s that the case's own columns do not show", async (key, value, label) => {
    fetchMock.mockResolvedValue(reply([detailRow({ payload: { ...detailRow().payload, [key]: value } })]));
    render(await casePage());
    expect(screen.getByText(label).nextElementSibling?.textContent).toBe(value.replaceAll("_", " "));
  });

  it.each([
    ["revoked", /was revoked, so it cannot be approved/, /because the source of the case has changed since/],
    ["superseded", /was replaced by a newer version, so it cannot be approved as it is/, /because the source of the case has changed since/],
    ["evidence_outdated", /evidence attached to this case does not hold now, so it cannot be approved as it is\./, /because the evidence attached to the case does not hold now/],
  ])("shows an approved case whose source state is %s as returned, with the approval as history", async (source_state, why, lapsed) => {
    fetchMock.mockResolvedValue(reply([detailRow({ ...EARLIER_APPROVAL, source_state })]));
    render(await casePage());
    expect(screen.getByText(why)).toBeTruthy();
    expect(document.body.textContent).toContain("Approved by another reviewer");
    expect(document.body.textContent).toContain("no longer counts");
    expect(document.body.textContent).toMatch(lapsed);
    expect(document.body.textContent).not.toMatch(/already approved/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Choose evidence" }) !== null).toBe(source_state !== "revoked");
  });

  describe("a case that takes no evidence, after its source changed (ADR-0018)", () => {
    const answerWith = (row: Record<string, unknown>, sources: Response | (() => Response)) =>
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/get_eval_case_review_v2")) return reply([detailRow({ ...REFUSAL, ...EARLIER_APPROVAL, ...row })]);
        if (url.endsWith("/list_eval_case_current_sources_v1")) return typeof sources === "function" ? sources() : sources;
        if (url === "/evals/decide") return reply({ ok: true });
        return reply({
          fileName: "synthetic-survey.pdf",
          versionNumber: 2,
          passages: [{ chunkId: NEW_VERSION_ID, chunkIndex: 0, page: 1, section: null, table: null, text: "<b>Synthetic</b> text.", dataClass: "internal" }],
          nextIndex: 7,
        });
      });
    const sentTo = (url: string) =>
      fetchMock.mock.calls.filter((call) => call[0] === url).map((call) => JSON.parse(String((call[1] as RequestInit).body)));

    it("offers the current version to read, and approves the case for exactly that one", async () => {
      answerWith({ source_state: "superseded" }, reply([currentSourceRow()]));
      render(await casePage());
      expect(document.body.textContent).toContain("synthetic-survey.pdf, version 2");
      fireEvent.click(screen.getByRole("button", { name: "Read synthetic-survey.pdf, version 2" }));
      const heading = await screen.findByRole("heading", { name: "synthetic-survey.pdf, version 2" });
      await waitFor(() => expect(document.activeElement).toBe(heading));
      expect(document.body.textContent).toContain("<b>Synthetic</b> text.");
      fireEvent.click(screen.getByRole("button", { name: "Next part" }));
      await waitFor(() => expect(sentTo(`/evals/${CASE_ID}/evidence/passages`)).toHaveLength(2));
      expect(sentTo(`/evals/${CASE_ID}/evidence/passages`)).toEqual([
        { action: "open", sourceVersionId: NEW_VERSION_ID, start: { fromIndex: 0 } },
        { action: "open", sourceVersionId: NEW_VERSION_ID, start: { fromIndex: 7 } },
      ]);
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(await screen.findByText("Approved.")).toBeTruthy();
      expect(sentTo("/evals/decide")).toEqual([
        { csrfToken: expect.any(String), caseId: CASE_ID, revision: 3, decision: "approve", sourceVersionIds: [NEW_VERSION_ID] },
      ]);
    });

    it("says that a raised class ended the approval, not that evidence did", async () => {
      answerWith({ source_state: "evidence_outdated" }, reply([currentSourceRow()]));
      render(await casePage());
      expect(document.body.textContent).toContain("no longer counts, because the data class of its source is now higher");
      expect(document.body.textContent).not.toMatch(/evidence attached/);
    });

    it("offers no approval when no version is published, and still a rejection", async () => {
      answerWith({ source_state: "superseded" }, reply([]));
      render(await casePage());
      expect(screen.getByText(/has no published version that you can read/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    });

    it("offers nothing to approve to the author", async () => {
      answerWith({ source_state: "superseded", created_by: REVIEWER }, reply([currentSourceRow()]));
      render(await casePage());
      expect(screen.queryByRole("button", { name: /Approve|Read/ })).toBeNull();
    });

    it("shows no decision when the current versions cannot be read", async () => {
      answerWith({ source_state: "superseded" }, reply({}, 500));
      render(await casePage());
      expect(screen.queryByRole("button")).toBeNull();
    });
  });

  it("shows the latest review and offers no second decision", async () => {
    const reviewed = detailRow({
      last_review_decision: "reject",
      last_review_edits: { reason: "Name the section" },
      last_reviewer_id: AUTHOR,
      last_reviewed_at: "2026-12-01T10:00:00+00:00",
    });
    fetchMock.mockResolvedValue(reply([reviewed]));
    render(await casePage());
    expect(document.body.textContent).toContain("Rejected by another reviewer");
    expect(document.body.textContent).toContain("Name the section");
    expect(document.body.textContent).toContain("This case was rejected. A rejection is final.");
    expect(document.body.textContent).not.toContain(AUTHOR);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("gives an unknown id, another tenant's case and a malformed id one answer", async () => {
    const answers: string[] = [];
    for (const id of [CASE_ID, "not-an-id"]) {
      fetchMock.mockResolvedValue(reply([]));
      render(await casePage(id));
      answers.push(document.body.textContent ?? "");
      expect(fetchMock).toHaveBeenCalledTimes(1); // a malformed id is never sent
      expect(screen.queryByRole("button")).toBeNull();
      cleanup();
    }
    expect(answers[0]).toContain("This case is not available");
    expect(answers[1]).toBe(answers[0]);
  });
});
