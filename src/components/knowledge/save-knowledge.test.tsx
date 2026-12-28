// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Answer } from "@/contracts/answer";
import { CreateKnowledgeSubmissionRequest } from "@/contracts/knowledge-submission";
import { ChatPanel } from "@/app/(tenant)/chat/chat-panel";
import { AnswerActions } from "@/components/chat/answer-actions";
import { RUN_ID, SOURCE_VERSION_CONFIDENTIAL, answeredFixture, refusedAnswer } from "@/platform/chat/chat-fixtures";

import { SAVE_MESSAGE, clearPendingRetries, submissionDraft } from "./save-knowledge";
import { NO_AUDIENCE_MESSAGE, PROPOSED_TEXT_MAX } from "./submission-review";

/** T-302 "Save as knowledge", driven through the control the chat answer renders. */

const AUDIENCES_URL = "/knowledge/submissions/audiences";
const SUBMIT_URL = "/api/knowledge/submissions";
const SITE = "51000000-0000-4000-8000-000000000001";
const COMPANY = "51000000-0000-4000-8000-000000000002";
const allowed = {
  ok: true,
  audiences: [
    { id: SITE, label: "Site A notes", allowed: true },
    { id: COMPANY, label: "Handbook", allowed: false, refusedReason: "not allowed by this answer's sources or data class" },
  ],
};
const lost = () => Response.json({ ok: false, error: "refused", message: "SQLSTATE 42501" }, { status: 403 });
const created = () => Response.json({ submissionId: "91000000-0000-4000-8000-000000000001" }, { status: 201 });
const failure = (status: number, code: string) => Response.json({ error: { code, message: "pg: secret-detail" } }, { status });

type Reply = () => Response | Promise<Response>;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearPendingRetries();
});

/** Each endpoint answers from its own list, in order; the last reply repeats. */
function stub(replies: { audiences?: Reply[]; submit?: Reply[] } = {}) {
  const queues: Record<string, Reply[]> = {
    [AUDIENCES_URL]: [...(replies.audiences ?? [() => Response.json(allowed)])],
    [SUBMIT_URL]: [...(replies.submit ?? [created])],
    "/chat/feedback": [() => Response.json({ ok: true })],
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const queue = queues[url] ?? [];
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next === undefined) throw new Error(`unexpected ${url}`);
    return next();
  });
  return { to: (url: string) => calls.filter((call) => call.url === url).map((call) => call.body) };
}

const answer = answeredFixture(RUN_ID);
const toggle = () => screen.getByRole("button", { name: "Save as knowledge" }) as HTMLButtonElement;
const text = () => screen.getByLabelText("Text to save") as HTMLTextAreaElement;
const submitButton = () => screen.getByRole("button", { name: "Submit for review" }) as HTMLButtonElement;
const alertText = async () => (await screen.findByRole("alert")).textContent;

async function open(of: Answer = answer) {
  render(<AnswerActions answer={of} />);
  fireEvent.click(toggle());
  await screen.findByLabelText("Text to save");
}

function chooseSite() {
  fireEvent.click(screen.getByLabelText("Site A notes"));
  fireEvent.click(screen.getByRole("checkbox"));
}

describe("which answers offer Save as knowledge (FAQ-0030)", () => {
  it("offers it on answered and partial answers, and asks the server nothing until it is opened", () => {
    const calls = stub();
    for (const status of ["answered", "partial"] as const) {
      render(<AnswerActions answer={{ ...answer, status }} />);
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      cleanup();
    }
    expect(calls.to(AUDIENCES_URL)).toHaveLength(0);
  });

  it("never offers it on a refused or unavailable answer", () => {
    const refused = refusedAnswer(RUN_ID, "Not covered.");
    for (const other of [refused, { ...refused, status: "unavailable", refusalKey: "unavailable" } as Answer]) {
      render(<AnswerActions answer={other} />);
      expect(screen.queryByRole("button", { name: /save as knowledge/i })).toBeNull();
      cleanup();
    }
  });
});

describe("the draft keeps what the answer says about itself", () => {
  const claim = answer.claims[0]!;
  const qualified: Answer = {
    ...answer,
    status: "partial",
    claims: [{ ...claim, limitations: ["Checked for one airframe only."] }],
    unknowns: ["Wind limits were not found."],
    conflicts: ["The manual says 25 percent, the procedure says 30 percent."],
    truncation: ["Two older surveys."],
  };

  const panel = (of: Answer) => (
    <ChatPanel experts={[{ key: "uav", label: "UAV" }]} initial={{ conversationId: RUN_ID, expertKey: "uav", turns: [{ role: "assistant", answer: of, progress: [] }] }} />
  );

  it("carries every caveat line and the status in the words the chat answer shows", () => {
    // Read from the rendered answer, so a label changed there and not here fails.
    render(panel(qualified));
    const heading = screen.getByText("What this answer does not cover");
    const shown = within(heading.closest("details") as HTMLElement).getAllByRole("listitem", { hidden: true }).map((item) => item.textContent ?? "");
    expect(shown).toHaveLength(3);
    const status = screen.getByText(qualified.summary).nextElementSibling?.firstElementChild?.textContent ?? "";
    expect(status).toBe("Partly answered: see the notes below");
    const lines = submissionDraft(qualified).split("\n");
    expect(lines[0]).toBe(status);
    // The heading, then exactly the lines under it in the chat, in the chat's order.
    expect(lines.slice(lines.indexOf(`${heading.textContent}:`))).toEqual([`${heading.textContent}:`, ...shown]);
  });

  it("puts each limitation straight after its own claim, as the chat does, and repeats a shared sentence", () => {
    // Every limited claim carries the same sentence (#705), and the summary already holds claim C's text.
    const same = "This statement is not directly supported by the cited sources.";
    const limited: Answer = {
      ...qualified,
      summary: "Survey findings. Claim C text.",
      claims: [
        { ...claim, id: "a", text: "Claim A text.", limitations: [same] },
        { ...claim, id: "b", text: "Claim B text.", limitations: [] },
        { ...claim, id: "c", text: "Claim C text.", limitations: [same, "Checked for one airframe only."] },
      ],
    };
    render(panel(limited));
    const evidence = screen.getByRole("region", { name: "Evidence" });
    const pairs = [...evidence.querySelectorAll(":scope > ol > li")].map((item) => ({
      claim: item.querySelector(":scope > p")?.textContent ?? "",
      limitations: [...item.querySelectorAll('[aria-label="Limitations"] > li')].map((line) => line.textContent ?? ""),
    }));
    expect(pairs.map((pair) => pair.limitations.length)).toEqual([1, 0, 2]);
    const lines = submissionDraft(limited).split("\n");
    // Between the summary and the heading: every claim the chat shows, each followed by its own lines.
    expect(lines.slice(2, lines.indexOf("What this answer does not cover:"))).toEqual(
      pairs.flatMap((pair) => [pair.claim, ...pair.limitations]),
    );
    expect(lines.filter((line) => line === `Limitation: ${same}`)).toHaveLength(2);
  });

  it("writes every claim, even when the summary holds the same words", () => {
    // The summary may be denying them, and the chat still shows the claim.
    const denied: Answer = {
      ...answer,
      summary: "It is not true that night flights are allowed.",
      claims: [{ ...claim, text: "night flights are allowed", limitations: [] }],
    };
    expect(submissionDraft(denied)).toBe(`${denied.summary}\nnight flights are allowed`);
    const repeated = { ...answer, summary: `Intro. ${claim.text}` };
    expect(submissionDraft(repeated)).toBe(`${repeated.summary}\n${claim.text}`);
  });

  it("keeps a limitation when no other caveat exists, without the not-covered heading the chat does not show", () => {
    expect(submissionDraft({ ...answer, claims: [{ ...claim, limitations: ["One site only."] }] })).toBe(
      `${answer.summary}\n${claim.text}\nLimitation: One site only.`,
    );
  });

  it("submits an untouched qualified draft whole, as kind answer", async () => {
    const calls = stub();
    await open(qualified);
    chooseSite();
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(calls.to(SUBMIT_URL)[0]).toMatchObject({ kind: "answer", proposedText: submissionDraft(qualified) });
  });

  it("keeps a caveat even when the summary holds the same line", () => {
    // The line may be in a list of what the summary does cover, so it says nothing about the caveat.
    const summary = "This covers:\nNight flights";
    expect(submissionDraft({ ...answer, summary, claims: [], unknowns: ["Night flights"] })).toBe(
      `${summary}\nWhat this answer does not cover:\nNight flights`,
    );
  });

  it("adds neither a status nor a caveat heading to an answer without any", () => {
    expect(submissionDraft(answer)).toBe(`${answer.summary}\n${claim.text}`);
  });

  it("never cuts a draft that is too long: the caveats stay and the form refuses it", async () => {
    const calls = stub();
    const many = Array.from({ length: 30 }, (_, index) => ({ ...claim, id: `c${index}`, text: `${index} `.padEnd(8000, "x") }));
    await open({ ...qualified, claims: many });
    expect(text().value.length).toBeGreaterThan(PROPOSED_TEXT_MAX);
    expect(text().value).toContain("Left out: Two older surveys.");
    chooseSite();
    expect(submitButton().disabled).toBe(true);
    expect(await alertText()).toContain("200000");
    expect(calls.to(SUBMIT_URL)).toHaveLength(0);
  });
});

describe("opening the form", () => {
  it("sends only the run id, then shows the sources, the text and the server's audiences", async () => {
    const calls = stub();
    await open();
    expect(calls.to(AUDIENCES_URL)).toEqual([{ runId: RUN_ID }]);
    expect(screen.getByText(/grid four of the sample site was surveyed twice/)).toBeTruthy();
    expect(text().value).toContain(answer.summary);
    expect(text().value).toContain(answer.claims[0]?.text);
    expect(screen.getByLabelText("Site A notes").matches(":disabled")).toBe(false);
    expect(screen.getByLabelText(/Handbook \(not allowed by this answer's sources or data class\)/).matches(":disabled")).toBe(true);
    expect(document.body.innerHTML).not.toMatch(new RegExp(`${RUN_ID}|${SITE}|${SOURCE_VERSION_CONFIDENTIAL}`));
  });

  it("says which cited source is itself a saved answer (ADR-0030)", async () => {
    stub();
    const claim = answer.claims[0]!;
    await open({ ...answer, claims: [{ ...claim, evidence: claim.evidence.map((ref) => (ref.kind === "chunk" ? { ...ref, savedAnswer: true as const } : ref)) }] });
    expect(document.body.textContent).toContain("Saved answer, reviewed by a colleague");
  });

  it("moves focus to the form's heading and announces the read in a region that was already there", async () => {
    let release: (response: Response) => void = () => undefined;
    stub({ audiences: [() => new Promise<Response>((resolve) => (release = resolve))] });
    const { container } = render(<AnswerActions answer={answer} />);
    const regions = [...container.querySelectorAll('[role="status"]')];
    expect(regions.map((region) => region.textContent)).toEqual(["", ""]);
    fireEvent.click(toggle());
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Save as knowledge" }));
    expect(regions.some((region) => region.textContent === SAVE_MESSAGE.loading)).toBe(true);
    release(Response.json(allowed));
    await screen.findByLabelText("Text to save");
    expect(regions.some((region) => region.textContent === SAVE_MESSAGE.ready)).toBe(true);
    // A level below this control's own heading.
    expect(screen.getByRole("heading", { level: 4, name: "Sources this answer cites" })).toBeTruthy();
  });

  it("announces that the answer cannot be saved when opening finds that out", async () => {
    stub({ audiences: [lost] });
    const { container } = render(<AnswerActions answer={answer} />);
    const regions = [...container.querySelectorAll('[role="status"]')];
    fireEvent.click(toggle());
    await screen.findByLabelText("Text to save");
    expect(regions.some((region) => region.textContent === SAVE_MESSAGE.cannotSave)).toBe(true);
  });

  it("does not announce an answer with no evidence as ready", async () => {
    stub();
    const inference = { ...answer.claims[0]!, type: "inference" as const, evidence: [], limitations: ["Not in the documents."] };
    const { container } = render(<AnswerActions answer={{ ...answer, status: "partial", claims: [inference] }} />);
    fireEvent.click(toggle());
    await screen.findByText(/cites no sources/);
    const announced = [...container.querySelectorAll('[role="status"]')].map((region) => region.textContent);
    expect(announced).toContain(SAVE_MESSAGE.cannotSave);
    expect(announced).not.toContain(SAVE_MESSAGE.ready);
  });

  it("says to sign in, and not that something was not saved, when the session ended before opening", async () => {
    stub({ audiences: [() => failure(401, "unauthorized")] });
    render(<AnswerActions answer={answer} />);
    fireEvent.click(toggle());
    expect(await alertText()).toBe(SAVE_MESSAGE.signedOutOnOpen);
    expect(SAVE_MESSAGE.signedOutOnOpen).not.toMatch(/not saved|copy/i);
  });

  it("gives the real reason for an answer that rests on records alone", async () => {
    stub();
    const record = { kind: "record", toolCallId: "t1", recordType: "flight", recordId: "r1", recordVersion: 1, observedAt: answer.asOf } as const;
    await open({ ...answer, claims: [{ ...answer.claims[0]!, evidence: [record] }] });
    expect(screen.getByText(SAVE_MESSAGE.uncheckedEvidence)).toBeTruthy();
    expect(screen.queryByText(/cites no sources/)).toBeNull();
    expect(submitButton().disabled).toBe(true);
  });

  it("gives each form its own field ids", async () => {
    stub();
    render(<><AnswerActions answer={answer} /><AnswerActions answer={answer} /></>);
    for (const control of screen.getAllByRole("button", { name: "Save as knowledge" })) fireEvent.click(control);
    const fields = await waitFor(() => {
      const found = screen.getAllByLabelText("Text to save");
      expect(found).toHaveLength(2);
      return found;
    });
    expect(new Set(fields.map((field) => field.id)).size).toBe(2);
  });

  it("shows no way to submit when no audience is allowed, with the server's reason", async () => {
    const reason = "The cited sources belong to different projects.";
    const none = { ...allowed, audiences: allowed.audiences.map((option) => ({ ...option, allowed: false })) };
    stub({ audiences: [() => Response.json({ ...none, refusal: reason })] });
    await open();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
    cleanup();
    stub({ audiences: [() => Response.json({ ok: true, audiences: [] })] });
    await open();
    expect(screen.getByText(NO_AUDIENCE_MESSAGE)).toBeTruthy();
  });

  it("says the sources can no longer be read when access was lost since the answer", async () => {
    stub({ audiences: [lost] });
    await open();
    expect(screen.getByText(SAVE_MESSAGE.sourcesLost)).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
    expect(document.body.textContent).not.toContain("42501");
  });

  it("offers a retry after an outage, and treats a malformed reply as one", async () => {
    stub({ audiences: [() => failure(503, "x"), () => Response.json({ ok: true, audiences: [{ id: SITE }] }), () => Response.json(allowed)] });
    render(<AnswerActions answer={answer} />);
    fireEvent.click(toggle());
    expect(await alertText()).toBe(SAVE_MESSAGE.audiencesUnavailable);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await alertText()).toBe(SAVE_MESSAGE.audiencesUnavailable);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Text to save")).toBeTruthy();
  });

  it("will not save an answer that rests on evidence containment cannot check, or on a restricted class", async () => {
    stub();
    const record = { kind: "record", toolCallId: "t1", recordType: "flight", recordId: "r1", recordVersion: 1, observedAt: answer.asOf } as const;
    const claim = answer.claims[0]!;
    await open({ ...answer, claims: [{ ...claim, evidence: [...claim.evidence, record] }] });
    expect(screen.getByText(SAVE_MESSAGE.uncheckedEvidence)).toBeTruthy();
    expect(screen.getByLabelText(/Site A notes/).matches(":disabled")).toBe(true);
    cleanup();
    await open({ ...answer, dataClass: "restricted" });
    expect(screen.getByText(SAVE_MESSAGE.restricted)).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
  });
});

describe("submitting", () => {
  it("posts the run, the text and the confirmed audience, with no citation list, then says so", async () => {
    const calls = stub();
    await open();
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Site A notes"));
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    const before = text().value;
    fireEvent.click(submitButton());
    const done = await screen.findByText(SAVE_MESSAGE.saved);
    expect(done.closest('[role="status"]')).not.toBeNull();
    expect(document.activeElement).toBe(done);
    expect(calls.to(SUBMIT_URL)).toEqual([
      {
        collectionId: SITE,
        kind: "answer",
        proposedText: before,
        contextDataClass: answer.dataClass,
        agentRunId: RUN_ID,
        retryId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      },
    ]);
    expect(CreateKnowledgeSubmissionRequest.safeParse(calls.to(SUBMIT_URL)[0]).success).toBe(true);
    // Already submitted: the same text cannot be sent again from here.
    expect(screen.queryByRole("button", { name: "Save as knowledge" })).toBeNull();
  });

  it("sends the same retry id when the same save is retried after a lost reply (#835)", async () => {
    const calls = stub({ submit: [() => Promise.reject(new Error("offline")), created] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.unconfirmed);
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    const [first, retry] = calls.to(SUBMIT_URL);
    expect(first?.retryId).toEqual(expect.any(String));
    expect(retry?.retryId).toBe(first?.retryId);
  });

  it("sends the same retry id when the same unconfirmed save is retried after the form is closed and opened again (#835)", async () => {
    const calls = stub({ submit: [() => failure(503, "backend_failure"), created] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.unconfirmed);
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    await screen.findByLabelText("Text to save");
    chooseSite();
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    const [first, retry] = calls.to(SUBMIT_URL);
    expect(first?.retryId).toEqual(expect.any(String));
    expect(retry?.retryId).toBe(first?.retryId);
  });

  it("sends a new retry id for a different note from the same answer (#835)", async () => {
    const calls = stub({ submit: [() => Promise.reject(new Error("offline")), created] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.unconfirmed);
    fireEvent.change(text(), { target: { value: "A different note." } });
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    const [first, second] = calls.to(SUBMIT_URL);
    expect(first?.retryId).toEqual(expect.any(String));
    expect(second?.retryId).toEqual(expect.any(String));
    expect(second?.retryId).not.toBe(first?.retryId);
    expect(second).toMatchObject({ proposedText: "A different note." });
  });

  it("sends a new retry id for a new save after a confirmed one (#835)", async () => {
    const calls = stub({ submit: [created, created] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    cleanup();
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    await waitFor(() => expect(calls.to(SUBMIT_URL)).toHaveLength(2));
    const [first, second] = calls.to(SUBMIT_URL);
    expect(first?.proposedText).toBe(second?.proposedText);
    expect(second?.retryId).toEqual(expect.any(String));
    expect(second?.retryId).not.toBe(first?.retryId);
  });

  it("says a reused retry id was not saved, without blaming the audience, and sends a new id next (#886)", async () => {
    const calls = stub({ submit: [() => failure(409, "retry_id_reused"), created] });
    await open();
    chooseSite();
    const before = text().value;
    fireEvent.click(submitButton());
    const shown = await alertText();
    expect(shown).toBe(SAVE_MESSAGE.retryIdReused);
    expect(shown).toMatch(/not saved/);
    expect(shown).not.toMatch(/audience|secret-detail/);
    // The audience is not in question: it is not read again and stays chosen, and the text stays.
    expect(calls.to(AUDIENCES_URL)).toHaveLength(1);
    expect(text().value).toBe(before);
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    const [first, second] = calls.to(SUBMIT_URL);
    expect(second?.retryId).toEqual(expect.any(String));
    expect(second).toEqual({ ...first, retryId: second?.retryId });
    expect(second?.retryId).not.toBe(first?.retryId);
  });

  it("keeps an unconfirmed note out of browser storage (#853 B1)", async () => {
    stub({ submit: [() => failure(503, "backend_failure")] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.unconfirmed);
    expect(JSON.stringify(sessionStorage)).not.toContain(submissionDraft(answer));
    expect(sessionStorage.length).toBe(0);
  });

  it("submits edited text as a correction", async () => {
    const calls = stub();
    await open();
    fireEvent.change(text(), { target: { value: "The reserve is 30 percent." } });
    chooseSite();
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(calls.to(SUBMIT_URL)[0]).toMatchObject({ kind: "correction", proposedText: "The reserve is 30 percent." });
  });

  it("sends one request for a double submit, and cannot be closed while it is pending", async () => {
    let release: (response: Response) => void = () => undefined;
    const calls = stub({ submit: [() => new Promise<Response>((resolve) => (release = resolve))] });
    await open();
    chooseSite();
    const form = screen.getByRole("form", { name: "Save as knowledge" });
    // In one batch, so the second arrives before the pending state has rendered.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(toggle().disabled).toBe(true);
    expect(within(form).getByRole("status").textContent).toContain("Submitting");
    release(created());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(calls.to(SUBMIT_URL)).toHaveLength(1);
  });

  it("blocks empty and oversized text before any request", async () => {
    const calls = stub();
    await open();
    chooseSite();
    fireEvent.change(text(), { target: { value: " \n " } });
    expect(submitButton().disabled).toBe(true);
    fireEvent.change(text(), { target: { value: "x".repeat(200_001) } });
    expect(submitButton().disabled).toBe(true);
    expect(await alertText()).toContain("200000");
    expect(calls.to(SUBMIT_URL)).toHaveLength(0);
  });

  it.each([
    ["a validation error", () => failure(400, "invalid_request"), SAVE_MESSAGE.invalid],
    ["a body over the size limit", () => failure(413, "payload_too_large"), SAVE_MESSAGE.invalid],
    ["an expired session", () => failure(401, "unauthorized"), SAVE_MESSAGE.signedOut],
    ["an outage", () => failure(503, "backend_failure"), SAVE_MESSAGE.unconfirmed],
    ["a dropped connection", () => Promise.reject(new Error("offline secret-detail")), SAVE_MESSAGE.unconfirmed],
    ["a success without an id", () => Response.json({}, { status: 201 }), SAVE_MESSAGE.unconfirmed],
  ] as Array<[string, Reply, string]>)("keeps the employee's text after %s and can be retried", async (_name, reply, message) => {
    const calls = stub({ submit: [reply, created] });
    await open();
    fireEvent.change(text(), { target: { value: "My careful wording." } });
    chooseSite();
    submitButton().focus();
    fireEvent.click(submitButton());
    // jsdom keeps focus on the button after it is disabled; a browser drops it to the page body.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(await alertText()).toBe(message);
    expect(document.activeElement).toBe(screen.getByRole("alert"));
    expect(document.body.textContent).not.toContain("secret-detail");
    expect(text().value).toBe("My careful wording.");
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(calls.to(SUBMIT_URL)[1]).toMatchObject({ proposedText: "My careful wording." });
  });

  it("re-reads after a source was revoked: nothing is saved, nothing can be chosen, the text stays", async () => {
    const calls = stub({ audiences: [() => Response.json(allowed), lost], submit: [() => failure(403, "tenancy")] });
    await open();
    fireEvent.change(text(), { target: { value: "My careful wording." } });
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.sourcesLost);
    expect(calls.to(AUDIENCES_URL)).toHaveLength(2);
    expect(screen.queryByLabelText("Site A notes")).toBeNull();
    expect(submitButton().disabled).toBe(true);
    expect(text().value).toBe("My careful wording.");
  });

  it.each([
    ["an outage", () => failure(503, "x")],
    ["a suspended membership", () => Response.json({ ok: false, error: "membership_not_active" }, { status: 403 })],
  ] as Array<[string, Reply]>)("still says the save was refused when the re-read fails on %s", async (_name, reply) => {
    stub({ audiences: [() => Response.json(allowed), reply], submit: [() => failure(403, "tenancy")] });
    await open();
    fireEvent.change(text(), { target: { value: "My careful wording." } });
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.refusedUnexplained);
    expect(SAVE_MESSAGE.refusedUnexplained).toMatch(/not saved/);
    expect(text().value).toBe("My careful wording.");
  });

  it("refuses text within the character limit that the submit route would find too large", async () => {
    const calls = stub();
    await open();
    chooseSite();
    fireEvent.change(text(), { target: { value: "地".repeat(80_000) } });
    expect(submitButton().disabled).toBe(true);
    expect(await alertText()).toMatch(/about 73000 characters/);
    fireEvent.change(text(), { target: { value: "地".repeat(73_000) } });
    expect(submitButton().disabled).toBe(false);
    expect(calls.to(SUBMIT_URL)).toHaveLength(0);
  });

  // Today the RPC helper drops DETAIL, so a containment refusal arrives as `rejected`; both are 409.
  it.each(["audience_refused", "rejected"])("re-reads after %s and offers only what the server now allows", async (code) => {
    const now = { ok: true, audiences: [{ ...allowed.audiences[0], allowed: false }, { id: COMPANY, label: "Handbook", allowed: true }] };
    const calls = stub({ audiences: [() => Response.json(allowed), () => Response.json(now)], submit: [() => failure(409, code), created] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.audienceRefused);
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Handbook"));
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(calls.to(SUBMIT_URL)[1]).toMatchObject({ collectionId: COMPANY });
  });

  it("asks for a new confirmation when the re-read changes what the chosen audience means", async () => {
    const wider = { ok: true, audiences: [{ id: SITE, label: "Site A notes (everyone)", allowed: true }] };
    stub({ audiences: [() => Response.json(allowed), () => Response.json(wider)], submit: [() => failure(409, "rejected")] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    await alertText();
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(submitButton().disabled).toBe(true);
  });

  it("explains a refusal of an audience the sources do allow (the collection's class, D-50)", async () => {
    stub({ submit: [() => failure(409, "rejected")] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.notAccepted);
  });
});

describe("a suggested correction", () => {
  async function correct(value: string) {
    fireEvent.click(screen.getByRole("button", { name: "Suggest correction" }));
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value } });
    const send = screen.getByRole("button", { name: "Send correction" });
    send.focus();
    fireEvent.click(send);
    await screen.findByText("Thanks, your feedback was saved.");
  }

  it("carries into the draft and leaves the answer object alone", async () => {
    const calls = stub();
    const frozen = JSON.stringify(answer);
    render(<AnswerActions answer={answer} />);
    await correct("The reserve is 30 percent.");
    fireEvent.click(toggle());
    await screen.findByLabelText("Text to save");
    expect(text().value).toBe("The reserve is 30 percent.");
    chooseSite();
    fireEvent.click(submitButton());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(calls.to(SUBMIT_URL)[0]).toMatchObject({ kind: "correction", proposedText: "The reserve is 30 percent." });
    expect(JSON.stringify(answer)).toBe(frozen);
  });

  it("arriving while a submit is pending does not hide that the submit succeeded", async () => {
    let release: (response: Response) => void = () => undefined;
    const calls = stub({ submit: [() => new Promise<Response>((resolve) => (release = resolve)), created] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    await correct("The reserve is 30 percent.");
    release(created());
    // New, so announced; but the draft is other text by now, and the note says so.
    const done = await screen.findByText(SAVE_MESSAGE.savedEarlier);
    expect(done.closest('[role="status"]')).not.toBeNull();
    // The saved correction had given focus back to its own button, which is still there.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Suggest correction" }));
    expect(calls.to(SUBMIT_URL)[0]).toMatchObject({ kind: "answer" });
    // The draft is now different text, so it is offered beside the note.
    fireEvent.click(toggle());
    await screen.findByLabelText("Text to save");
    expect(text().value).toBe("The reserve is 30 percent.");
    chooseSite();
    fireEvent.click(submitButton());
    const again = await screen.findByText(SAVE_MESSAGE.saved);
    expect(document.activeElement).toBe(again);
    expect(calls.to(SUBMIT_URL)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Save as knowledge" })).toBeNull();
  });

  it("being typed when a pending submit completes keeps the focus", async () => {
    let release: (response: Response) => void = () => undefined;
    stub({ submit: [() => new Promise<Response>((resolve) => (release = resolve))] });
    await open();
    chooseSite();
    fireEvent.click(submitButton());
    fireEvent.click(screen.getByRole("button", { name: "Suggest correction" }));
    const field = screen.getByLabelText("Your correction");
    field.focus();
    release(created());
    await screen.findByText(SAVE_MESSAGE.saved);
    expect(document.activeElement).toBe(field);
  });

  it("refused after an earlier save leaves a note about the earlier text only, and does not announce it again", async () => {
    stub({ submit: [created, () => failure(409, "rejected")] });
    await open();
    chooseSite();
    submitButton().focus();
    fireEvent.click(submitButton());
    const note = await screen.findByText(SAVE_MESSAGE.saved);
    expect(document.activeElement).toBe(note);
    await correct("The reserve is 30 percent.");
    const quiet = () => {
      expect(screen.queryByText(SAVE_MESSAGE.saved)).toBeNull();
      expect(screen.getByText(SAVE_MESSAGE.savedEarlier).closest('[role="status"], [role="alert"], [aria-live]')).toBeNull();
    };
    quiet();
    fireEvent.click(toggle());
    await screen.findByLabelText("Text to save");
    expect(screen.queryByText(SAVE_MESSAGE.savedEarlier)).toBeNull();
    chooseSite();
    fireEvent.click(submitButton());
    expect(await alertText()).toBe(SAVE_MESSAGE.notAccepted);
    fireEvent.click(toggle());
    quiet();
  });

  it("is added after text the employee already edited, never over it", async () => {
    stub();
    await open();
    fireEvent.change(text(), { target: { value: "My careful wording." } });
    await correct("The reserve is 30 percent.");
    expect(text().value).toBe("My careful wording.\n\nThe reserve is 30 percent.");
  });

  it("does not carry when the rating was not saved", async () => {
    stub();
    vi.stubGlobal("fetch", async (url: string) => (url === "/chat/feedback" ? failure(503, "x") : Response.json(allowed)));
    render(<AnswerActions answer={answer} />);
    fireEvent.click(screen.getByRole("button", { name: "Suggest correction" }));
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "Lost?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send correction" }));
    await screen.findByRole("alert");
    fireEvent.click(toggle());
    await screen.findByLabelText("Text to save");
    expect(text().value).toContain(answer.summary);
  });
});
