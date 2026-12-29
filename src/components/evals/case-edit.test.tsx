// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CaseEdit, type CaseEditItem } from "./case-edit";

const CASE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ITEM: CaseEditItem = {
  id: CASE_ID,
  revision: 3,
  pilot: false,
  question: "How many passes?",
  answerPoints: ["Two passes.", "Grid four."],
  forbiddenClaims: [],
  claimTypes: ["source_fact"],
  caseType: "answerable",
  expectedStatus: "answered",
  refusalKey: null,
  citationRequired: true,
  loses: "its approval and its evidence",
};

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const show = (overrides: Partial<CaseEditItem> = {}) =>
  render(<CaseEdit csrfToken="synthetic-token" item={{ ...ITEM, ...overrides }} />);
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const save = () => click(/^(Save the edit|Saving…)$/);
const sent = () => {
  const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return JSON.parse(String(init.body)) as { edits: Record<string, unknown> };
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("CaseEdit (#674)", () => {
  it("sends only what changed, with the revision it showed, and takes focus to the outcome", async () => {
    show();
    expect(screen.getByText(/removes its approval and its evidence/)).toBeTruthy();
    type("Question", "How many passes over grid four?");
    answer({ ok: true });
    save();
    const done = await screen.findByRole("heading", { name: "Edit saved" });
    await waitFor(() => expect(document.activeElement).toBe(done));
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/evals/decide");
    expect(sent()).toEqual({
      csrfToken: "synthetic-token",
      caseId: CASE_ID,
      revision: 3,
      decision: "edit",
      edits: { question: "How many passes over grid four?" },
    });
    expect(document.body.textContent).toMatch(/Approve it as a separate decision/);
    expect(screen.getByRole("link", { name: "Open the case" }).getAttribute("href")).toBe(`/evals/${CASE_ID}`);
  });

  it("adds, changes and removes entries of both lists", async () => {
    show();
    click("Add an answer point");
    expect(document.activeElement).toBe(screen.getByLabelText("Answer point 3"));
    type("Answer point 3", "Below the wind limit.");
    click("Remove answer point 1");
    expect(screen.queryByLabelText("Answer point 3")).toBeNull();
    click("Add a claim");
    type("Claim 1", "Three passes.");
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({
      expectedAnswerPoints: ["Grid four.", "Below the wind limit."],
      forbiddenClaims: ["Three passes."],
    });
  });

  it("sets the refusal and the citation that go with the expected status", async () => {
    show();
    fireEvent.change(screen.getByLabelText("Case type"), { target: { value: "must_refuse" } });
    fireEvent.change(screen.getByLabelText("Expected answer status"), { target: { value: "refused" } });
    save();
    expect(screen.getByRole("alert").textContent).toMatch(/Choose the expected refusal/);
    expect(document.activeElement).toBe(screen.getByLabelText("Expected refusal"));
    fireEvent.change(screen.getByLabelText("Expected refusal"), { target: { value: "no_evidence" } });
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({
      caseType: "must_refuse",
      expectedAnswerStatus: "refused",
      expectedRefusalKey: "no_evidence",
      citationRequired: false,
    });
  });

  it("sets the refusal itself when no service is expected", async () => {
    show();
    fireEvent.change(screen.getByLabelText("Expected answer status"), { target: { value: "unavailable" } });
    expect(screen.queryByLabelText("Expected refusal")).toBeNull();
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({ expectedAnswerStatus: "unavailable", expectedRefusalKey: "unavailable", citationRequired: false });
  });

  it("takes the refusal away and requires a citation again when an answer is expected", async () => {
    show({ expectedStatus: "unavailable", refusalKey: "unavailable", citationRequired: false });
    fireEvent.change(screen.getByLabelText("Expected answer status"), { target: { value: "partial" } });
    expect(screen.queryByLabelText("Expected refusal")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "A citation is required" })).toBeNull();
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({ expectedAnswerStatus: "partial", expectedRefusalKey: null, citationRequired: true });
  });

  it("lets a citation be turned on, and offers no way to turn one off for an answer", async () => {
    show();
    expect(screen.queryByRole("checkbox", { name: "A citation is required" })).toBeNull();
    cleanup();
    show({ citationRequired: false });
    fireEvent.click(screen.getByRole("checkbox", { name: "A citation is required" }));
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({ citationRequired: true });
  });

  it("edits a pilot case without asking for what a pilot case does not have", async () => {
    show({ pilot: true, answerPoints: null, forbiddenClaims: null, claimTypes: null, expectedStatus: null, citationRequired: null });
    type("Question", "Which antenna suits the slab scan?");
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({ question: "Which antenna suits the slab scan?" });
  });

  it("fills in what a draft that is not a pilot case must have", async () => {
    show({ forbiddenClaims: null, citationRequired: null });
    answer({ ok: true });
    save();
    await screen.findByRole("heading", { name: "Edit saved" });
    expect(sent().edits).toEqual({ forbiddenClaims: [], citationRequired: true });
  });

  it.each<[string, () => void, RegExp, string]>([
    ["nothing changed", () => {}, /Change something first/, "Question"],
    ["the question is blank", () => type("Question", " "), /Write the question/, "Question"],
    ["an answer point is blank", () => type("Answer point 2", ""), /Answer point 2 is empty/, "Answer point 2"],
    ["no claim type is chosen", () => fireEvent.click(screen.getByLabelText("source fact")), /at least one claim type/, "source fact"],
  ])("says so when %s, takes focus there, and sends nothing", (_what, change, message, field) => {
    show();
    change();
    save();
    expect(screen.getByRole("alert").textContent).toMatch(message);
    expect(document.activeElement).toBe(screen.getByLabelText(field));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a claim type unticked and ticked again is no edit, and must not cost the case its approval", () => {
    show({ claimTypes: ["source_fact", "inference"] });
    const [first] = screen.getAllByRole<HTMLInputElement>("checkbox", { checked: true });
    fireEvent.click(first!);
    fireEvent.click(first!);
    expect(first!.checked).toBe(true);
    save();
    expect(screen.getByText(/Change something first/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["Question", 4000, "Shorten the question to at most 4,000 characters."],
    ["Answer point 1", 2000, "Shorten answer point 1 to at most 2,000 characters."],
    ["Claim 1", 2000, "Shorten claim 1 to at most 2,000 characters."],
  ])("keeps a text over the limit and says so: %s", (label, limit, message) => {
    show({ answerPoints: ["Point."], forbiddenClaims: ["Claim."] });
    const box = screen.getByLabelText<HTMLTextAreaElement>(label);
    expect(box.hasAttribute("maxlength")).toBe(false);
    type(label, "x".repeat(limit + 1));
    save();
    expect(screen.getByRole("alert").textContent).toBe(message);
    expect(document.activeElement).toBe(box);
    expect(box.value).toHaveLength(limit + 1);
    expect(fetchMock).not.toHaveBeenCalled();
    answer({ ok: true });
    type(label, "x".repeat(limit));
    save();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("needs an answer point", () => {
    show({ answerPoints: ["Two passes."] });
    click("Remove answer point 1");
    save();
    expect(screen.getByRole("alert").textContent).toMatch(/at least one answer point/);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add an answer point" }));
  });

  it("keeps the typed text and shows the server's reason on a conflict or a lost answer", async () => {
    show();
    type("Question", "Typed by the reviewer?");
    answer({ ok: false, message: "This case was decided or edited after you opened it." }, 409);
    save();
    expect((await screen.findByRole("alert")).textContent).toMatch(/decided or edited after you opened it/);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Question").value).toBe("Typed by the reviewer?");
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    save();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not be confirmed.*another tab/));
  });

  it("sends one edit for two clicks", async () => {
    show();
    type("Question", "Once?");
    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
    save();
    save();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(new Response(JSON.stringify({ ok: true })));
    await screen.findByRole("heading", { name: "Edit saved" });
  });
});
