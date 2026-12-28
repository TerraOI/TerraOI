// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { answeredFixture, CHUNK_FOUR, refusedAnswer, RUN_ID, SOURCE_VERSION_CONFIDENTIAL } from "@/platform/chat/chat-fixtures";
import type { Answer } from "@/contracts/answer";
import type { ChatFrame } from "@/platform/chat/envelope";
import { M1_ENDPOINTS } from "@/platform/gateway/gateway-fixtures";
import type { ConversationHistory as History, StoredConversation } from "@/platform/chat/store";
import { createFrameChannel, sseResponse } from "@/platform/chat/stream";
import { transcriptTurns, type Turn } from "@/platform/chat/transcript";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { ChatPanel } from "./chat-panel";
import { ConversationHistory } from "./history";

/**
 * T-203 chat UX: resume from server history, the evidence panel, and what must never reach the DOM.
 * Isolation of the rows themselves is SQL's (pgTAP 035); these tests pin what the browser shows.
 */

const EXPERTS = [{ key: "gpr-field-officer", label: "gpr-field-officer" }];
const CONVERSATION = "4a000000-0000-4000-8000-000000000001";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function storedHistory(withheld: boolean): History {
  const answer = answeredFixture(RUN_ID);
  return {
    conversation: {
      id: CONVERSATION,
      expertKey: "gpr-field-officer",
      projectId: null,
      status: "open",
      createdAt: "2026-11-25 09:00:00+00",
      lastActivityAt: "2026-11-25 09:05:00+00",
    },
    messages: [
      {
        id: "4c000000-0000-4000-8000-000000000002",
        seq: 2,
        role: "assistant",
        bodyText: answer.summary,
        dataClass: answer.dataClass,
        createdAt: "2026-11-25 09:05:00+00",
        runId: RUN_ID,
        run: {
          id: RUN_ID,
          status: "answered",
          answerStatus: "answered",
          dataClass: answer.dataClass,
          policyRevision: 1,
          expertVersions: answer.expertVersions,
          corpusGenerations: answer.corpusGenerations,
          asOf: "2026-11-25 09:05:00+00",
          withheld,
          answer: withheld ? null : answer,
        },
      },
      {
        id: "4c000000-0000-4000-8000-000000000001",
        seq: 1,
        role: "user",
        bodyText: "Was grid four surveyed twice?",
        dataClass: "internal",
        createdAt: "2026-11-25 09:00:00+00",
        runId: null,
        run: null,
      },
    ],
  };
}

describe("the status line after a verifier outage (#896 N1)", () => {
  const show = (answer: Answer) =>
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);

  it("a partial answer with nothing withheld does not say that something was, and points at the note below it", () => {
    // The note compose writes when no verifier ran and every claim was an exact quote (#549).
    const note = "Verification was unavailable for this answer, so only exact quotes from the documents are shown.";
    show({ ...answeredFixture(RUN_ID), status: "partial", truncation: [note] });
    const label = screen.getByText("Partly answered: see the notes below");
    const shown = screen.getByText(`Left out: ${note}`);
    expect(label.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/some of it was withheld/);
  });

  it("a refusal says that no answer could be verified, not that the documents do not cover the question", () => {
    show({ ...refusedAnswer(RUN_ID, "Related documents were found, but none could be verified."), refusalKey: "insufficient_support" });
    expect(screen.getByText("No answer that could be verified")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/do not cover this/);
  });
});

describe("resume from server history (F17)", () => {
  it("renders the stored transcript in order and continues the same conversation id", async () => {
    const history = storedHistory(false);
    const calls: Array<Record<string, unknown>> = [];
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse(channel).response;
    });
    const view = render(
      <ChatPanel
        experts={EXPERTS}
        initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: transcriptTurns(history) }}
      />,
    );
    const items = view.container.querySelectorAll("ol > li");
    expect(items[0]?.textContent).toContain("Was grid four surveyed twice?");
    expect(screen.getByText("Answered from your documents")).toBeTruthy();

    const box = view.container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "And the second pass?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.conversationId).toBe(CONVERSATION);
    channel.close();
  });

  it("a withheld run shows a fixed notice: no stored answer text and no evidence", () => {
    const history = storedHistory(true);
    const stored = history.messages.find((m) => m.role === "assistant")?.bodyText ?? "";
    expect(stored.length).toBeGreaterThan(0);
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: transcriptTurns(history) }} />);
    expect(screen.getByRole("note").textContent).toContain("no longer available to you");
    expect(screen.queryByRole("region", { name: "Evidence" })).toBeNull();
    expect(document.body.textContent).not.toContain(stored);
    expect(document.body.textContent).not.toContain("grid four of the sample site was surveyed twice");
  });

  it("an assistant turn with no verified answer never shows its stored text (§9.3)", () => {
    const history = storedHistory(false);
    const messages = history.messages.map((m) =>
      m.role === "assistant" && m.run !== null ? { ...m, run: { ...m.run, answer: null } } : m,
    );
    const stored = messages.find((m) => m.role === "assistant")?.bodyText ?? "";
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: transcriptTurns({ ...history, messages }) }} />);
    expect(screen.getByRole("note").textContent).toBe("No answer is available yet. Reload this page later, or ask again.");
    expect(document.body.textContent).not.toContain(stored);
  });
});

describe("evidence panel (T-203)", () => {
  it("shows freshness, numbered citations with locators, and nothing that names a provider or a record id", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);

    const base = { runId: RUN_ID, conversationId: CONVERSATION, emittedAt: "2026-11-25T09:00:00.000Z" };
    const frames: ChatFrame[] = [
      { kind: "progress", event: { ...base, type: "tier_changed", fromTier: 1, toTier: 2, reason: "provider_unavailable" } },
      { kind: "answer", answer: answeredFixture(RUN_ID), persisted: true },
    ];
    for (const frame of frames) channel.push(frame);
    channel.close();

    await waitFor(() => expect(screen.getByRole("region", { name: "Evidence" })).toBeTruthy());
    expect(screen.getByText(/as of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/)).toBeTruthy();
    expect(screen.getByText("[1.1]")).toBeTruthy();
    expect(screen.getAllByText(/characters \d+–\d+/).length).toBeGreaterThan(0);
    expectNoIdsOrProviders();
    // A citation opens from a button (#296): no link, and no storage path or token, reaches the DOM.
    expect(document.querySelectorAll("a")).toHaveLength(0);
    expect(document.body.innerHTML).not.toMatch(/storage\/v1|token=|knowledge\//);
  });

  it("says beside a source that it is a saved answer, and beside no other source (ADR-0030)", () => {
    const base = answeredFixture(RUN_ID);
    const claim = base.claims[0]!;
    const passage = claim.evidence[0]!;
    if (passage.kind !== "chunk") throw new Error("fixture");
    const answer: Answer = { ...base, claims: [{ ...claim, evidence: [passage, { ...passage, savedAnswer: true }] }] };
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    const [document_, saved] = [...screen.getByRole("region", { name: "Evidence" }).querySelectorAll("ul > li")];
    expect(saved?.textContent).toContain("Saved answer, reviewed by a colleague");
    expect(document_?.textContent).not.toContain("Saved answer");
    expectNoIdsOrProviders();
  });

  it("opens a cited passage in a new tab on click, and offers that for passages only (F24)", () => {
    const opened = vi.fn();
    vi.stubGlobal("open", opened);
    const base = answeredFixture(RUN_ID);
    const claim = base.claims[0]!;
    const answer: Answer = {
      ...base,
      claims: [{ ...claim, evidence: [...claim.evidence, { kind: "form_field", submissionId: HIDDEN_IDS.submission, fieldPath: "battery_pct", templateVersion: "v1" }] }],
    };
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    expect(opened).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^Open source/ }));
    expect(opened.mock.calls).toEqual([[`/api/evidence/${CHUNK_FOUR}`, "_blank", "noopener"]]);
    expectNoIdsOrProviders();
  });

  it("labels a reported conflict as possible, never as established (#633)", () => {
    // The composer reports a conflict and nothing verifies it, so the label must not state it as fact.
    const conflict = "Sources cited in this answer may disagree with each other.";
    const answer = { ...answeredFixture(RUN_ID), conflicts: [conflict] };
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    expect(screen.getByText(/may disagree with each other/).textContent).toBe(`Possible conflict: ${conflict}`);
  });

  describe("limitations sit under the claim they qualify (#705 N1)", () => {
    const LIMITATION = "This point may have limits that are not described here.";

    /** One claim per entry, each carrying that entry's limitations. */
    function renderClaims(limitationsPerClaim: string[][], rest: Partial<Answer> = {}) {
      const base = answeredFixture(RUN_ID);
      const claims = limitationsPerClaim.map((limitations, index) => ({
        ...base.claims[0]!,
        id: `claim-${index + 1}`,
        text: `Synthetic claim ${index + 1}.`,
        limitations,
      }));
      const answer: Answer = { ...base, claims, ...rest };
      render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    }

    function claimItem(index: number): HTMLElement {
      return screen.getByText(`Synthetic claim ${index}.`).closest("li") as HTMLElement;
    }

    it("shows the same sentence once under each claim that carries it, and under no other", () => {
      renderClaims([[LIMITATION], [], [LIMITATION]]);
      expect(within(claimItem(1)).getAllByText(`Limitation: ${LIMITATION}`)).toHaveLength(1);
      expect(within(claimItem(2)).queryByText(/^Limitation:/)).toBeNull();
      expect(within(claimItem(3)).getAllByText(`Limitation: ${LIMITATION}`)).toHaveLength(1);
      expect(screen.getAllByText(/^Limitation:/)).toHaveLength(2);
    });

    it("shows every limitation of a claim that has several", () => {
      renderClaims([["First limit.", "Second limit."]]);
      expect(within(claimItem(1)).getByText("Limitation: First limit.")).toBeTruthy();
      expect(within(claimItem(1)).getByText("Limitation: Second limit.")).toBeTruthy();
    });

    it("does not open the list of what the answer does not cover for limitations alone", () => {
      renderClaims([[LIMITATION]]);
      expect(screen.queryByText("What this answer does not cover")).toBeNull();
    });

    it("keeps limitations out of that list when it is shown for another reason", () => {
      renderClaims([[LIMITATION]], { unknowns: ["The documents used may not cover every part of this question."] });
      const list = screen.getByText("What this answer does not cover").closest("details") as HTMLElement;
      expect(within(list).getAllByRole("listitem", { hidden: true }).map((item) => item.textContent)).toEqual([
        "The documents used may not cover every part of this question.",
      ]);
    });
  });
});

/** Every id an answer, its evidence or its stored history carries. */
const HIDDEN_IDS = {
  run: RUN_ID,
  conversation: CONVERSATION,
  chunk: CHUNK_FOUR,
  sourceVersion: SOURCE_VERSION_CONFIDENTIAL,
  record: "record-7f3a",
  toolCall: "toolcall-7f3a",
  submission: "8a000000-0000-4000-8000-000000000001",
  message: "4c000000-0000-4000-8000-000000000002",
  claim: "claim-1",
};
const PROVIDER_NAMES = [...new Set<string>([...M1_ENDPOINTS.map((endpoint) => endpoint.providerKey), "claude", "deepseek", "openrouter", "workers_ai", "local_box", "anthropic"])];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Reads the serialized page, so an id in an attribute (data-*, id, href, value) fails like one in text. */
function expectNoIdsOrProviders() {
  const html = document.documentElement.outerHTML.toLowerCase();
  for (const [name, id] of Object.entries(HIDDEN_IDS)) expect(html, `${name} id`).not.toContain(id.toLowerCase());
  for (const provider of PROVIDER_NAMES) expect(html, "provider name").not.toContain(provider);
  expect(html).not.toMatch(UUID);
}

describe("no provider name or record id in the rendered HTML, attributes included (T-203)", () => {
  const base = { runId: RUN_ID, conversationId: CONVERSATION, emittedAt: "2026-11-25T09:00:00.000Z" };

  /** An answer that rests on all three kinds of evidence, each with its own ids. */
  function answerWithEveryEvidence(): Answer {
    const answer = answeredFixture(RUN_ID);
    const claim = answer.claims[0]!;
    return {
      ...answer,
      claims: [
        {
          ...claim,
          evidence: [
            ...claim.evidence,
            { kind: "record", toolCallId: HIDDEN_IDS.toolCall, recordType: "flight_log", recordId: HIDDEN_IDS.record, recordVersion: 2, observedAt: "2026-11-25T09:00:00.000Z" },
            { kind: "form_field", submissionId: HIDDEN_IDS.submission, fieldPath: "battery_pct", templateVersion: "v1" },
          ],
          limitations: ["This point may have limits that are not described here."],
        },
      ],
    };
  }

  it("holds while a live run reports progress, when its answer arrives and with the correction box open", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    const steps: Array<Record<string, unknown>> = [
      { type: "routing", expertKey: "gpr-field-officer", confidence: 0.9 },
      { type: "searching", retrievalMode: "lexical_only" },
      { type: "tier_changed", fromTier: 1, toTier: 2, reason: "provider_unavailable" },
    ];
    for (const step of steps) channel.push({ kind: "progress", event: { ...base, ...step } } as ChatFrame);
    await waitFor(() => expect(view.container.querySelectorAll('ul[aria-label="Progress"] li')).toHaveLength(steps.length));
    expectNoIdsOrProviders();

    channel.push({ kind: "answer", answer: answerWithEveryEvidence(), persisted: true });
    channel.close();
    await screen.findByRole("region", { name: "Evidence" });
    // The three citations are on the page, so their ids had the chance to be.
    expect(screen.getByText(/Record flight_log v2/)).toBeTruthy();
    expect(screen.getByText(/Form field battery_pct/)).toBeTruthy();
    expectNoIdsOrProviders();
    fireEvent.click(screen.getByRole("button", { name: "Suggest correction" }));
    expect(screen.getByRole("textbox", { name: "Your correction" })).toBeTruthy();
    expectNoIdsOrProviders();
  });

  it("holds for a conversation resumed from stored rows, readable or withheld", () => {
    for (const withheld of [false, true]) {
      render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: transcriptTurns(storedHistory(withheld)) }} />);
      expect(screen.getByText("Was grid four surveyed twice?")).toBeTruthy();
      expectNoIdsOrProviders();
      cleanup();
    }
  });
});

describe("history list", () => {
  const conversation: StoredConversation = {
    id: CONVERSATION,
    expertKey: "gpr-field-officer",
    projectId: null,
    status: "open",
    createdAt: "2026-11-25 09:00:00+00",
    lastActivityAt: "2026-11-25 09:05:00+00",
  };

  it("links each own conversation and marks the open one", () => {
    render(<ConversationHistory conversations={[conversation]} activeId={CONVERSATION} />);
    const link = screen.getByRole("link", { name: /gpr-field-officer/ });
    expect(link.getAttribute("href")).toBe(`/chat?c=${CONVERSATION}`);
    expect(link.getAttribute("aria-current")).toBe("page");
    // The address needs the conversation id, so that link is the one place it may appear.
    link.removeAttribute("href");
    expect(document.body.innerHTML).not.toContain(CONVERSATION);
  });

  it("shows an empty state for someone with no history", () => {
    render(<ConversationHistory conversations={[]} activeId={null} />);
    expect(screen.getByText("No conversations yet.")).toBeTruthy();
  });
});

describe("progress wording (T-203)", () => {
  async function progressText(event: Record<string, unknown>) {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    const base = { runId: RUN_ID, conversationId: CONVERSATION, emittedAt: "2026-11-25T09:00:00.000Z" };
    channel.push({ kind: "progress", event: { ...base, ...event } } as ChatFrame);
    await waitFor(() => expect(view.container.querySelectorAll('ul[aria-label="Progress"] li')).toHaveLength(1));
    const text = view.container.querySelector('ul[aria-label="Progress"] li')?.textContent ?? "";
    channel.close();
    return text;
  }

  it("states lexical_only as reduced search quality", async () => {
    expect(await progressText({ type: "searching", retrievalMode: "lexical_only" })).toMatch(/reduced search quality/);
  });

  it("hybrid search carries no degraded wording", async () => {
    expect(await progressText({ type: "searching", retrievalMode: "hybrid" })).not.toMatch(/reduced/);
  });

  it("tier_changed shows chain-position wording only", async () => {
    const text = await progressText({ type: "tier_changed", fromTier: 1, toTier: 2, reason: "provider_unavailable" });
    expect(text).toBe("Trying another route for this question…");
  });
});

describe("answer meta (T-203, #324 N1)", () => {
  /** The meta line under a delivered answer's summary, after the given progress events (if any). */
  async function answerMeta(progress: Array<Record<string, unknown>>) {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    const base = { runId: RUN_ID, conversationId: CONVERSATION, emittedAt: "2026-11-25T09:00:00.000Z" };
    for (const event of progress) channel.push({ kind: "progress", event: { ...base, ...event } } as ChatFrame);
    const answer = answeredFixture(RUN_ID);
    channel.push({ kind: "answer", answer, persisted: true });
    channel.close();
    const summary = await screen.findByText(answer.summary);
    // The progress list is gone once the answer is shown, so only the answer meta can carry the label.
    expect(view.container.querySelector('ul[aria-label="Progress"]')).toBeNull();
    return summary.nextElementSibling?.textContent ?? "";
  }

  it("labels an answer from a lexical_only run as reduced search quality", async () => {
    const meta = await answerMeta([{ type: "searching", retrievalMode: "lexical_only" }]);
    expect(meta).toContain("Answered from your documents");
    expect(meta).toContain("reduced search quality (keyword search only)");
  });

  it("does not label an answer from a hybrid run", async () => {
    const meta = await answerMeta([{ type: "searching", retrievalMode: "hybrid" }]);
    expect(meta).toContain("Answered from your documents");
    expect(meta).not.toMatch(/reduced search quality|keyword search only/);
  });

  it("does not label an answer when no searching event arrived", async () => {
    const meta = await answerMeta([]);
    expect(meta).toContain("Answered from your documents");
    expect(meta).not.toMatch(/reduced search quality|keyword search only/);
  });
});

describe("rating controls under a delivered answer (T-302, plan §7.4)", () => {
  const RATE = { name: "Rate this answer" } as const;

  /** Streams one answer through the panel, as a live turn does, and waits for its summary. */
  async function deliver(answer: Answer, persisted = true) {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    channel.push({ kind: "answer", answer, persisted });
    channel.close();
    await screen.findByText(answer.summary);
    return view;
  }

  it("shows Useful, Incorrect and Suggest correction on an answered answer, and Save as knowledge beside them", async () => {
    await deliver(answeredFixture(RUN_ID));
    const group = screen.getByRole("group", RATE);
    for (const label of ["Useful", "Incorrect", "Suggest correction"]) {
      expect(within(group).getByRole("button", { name: label })).toBeTruthy();
    }
    // Not a rating, so it is outside the rating group.
    expect(within(group).queryByRole("button", { name: /save as knowledge/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Save as knowledge" })).toBeTruthy();
  });

  it("shows the controls on a partial answer", async () => {
    await deliver({ ...answeredFixture(RUN_ID), status: "partial" });
    expect(screen.getByRole("group", RATE)).toBeTruthy();
  });

  it("shows the controls on an answer resumed from history, unrated", () => {
    const answer = answeredFixture(RUN_ID);
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    expect(screen.getByRole("group", RATE)).toBeTruthy();
    for (const label of ["Useful", "Incorrect", "Suggest correction"]) {
      expect(screen.getByRole("button", { name: label }).getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("posts the rating to /chat/feedback with that answer's run id and leaves the answer unchanged", async () => {
    const answer = answeredFixture(RUN_ID);
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      posts.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const view = render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    const block = view.container.querySelector('[data-status="answered"]') as HTMLElement;
    const summaryBefore = screen.getByText(answer.summary).outerHTML;
    const evidenceBefore = screen.getByRole("region", { name: "Evidence" }).outerHTML;

    fireEvent.click(screen.getByRole("button", { name: "Useful" }));
    await screen.findByText("Thanks, your feedback was saved.");

    expect(posts).toEqual([{ url: "/chat/feedback", body: { runId: RUN_ID, kind: "useful" } }]);
    expect(screen.getByRole("button", { name: "Useful" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(answer.summary).outerHTML).toBe(summaryBefore);
    expect(screen.getByRole("region", { name: "Evidence" }).outerHTML).toBe(evidenceBefore);
    expect(block.dataset.status).toBe("answered");
    // The run id travels in the request body only; it never reaches the DOM.
    expect(document.body.textContent).not.toContain(RUN_ID);
  });

  // #682: a refusal sent after access changed mid-run is not saved (the run stays running), and
  // rate_answer_v1 accepts only a finished run, so every rating of it would fail.
  it("shows no controls on a refusal the server could not save, and still shows the refusal", async () => {
    const refusal = refusedAnswer(RUN_ID, "The documents you may read do not cover this.");
    await deliver(refusal, false);
    expect(screen.getByText(refusal.summary)).toBeTruthy();
    expect(screen.queryByRole("group", RATE)).toBeNull();
    cleanup();
    await deliver(refusal, true);
    expect(screen.getByRole("group", RATE)).toBeTruthy();
  });

  // The save route reads the stored run, so a turn the server did not store has nothing to save. The
  // stream carries only refusals unsaved, so an unsaved answer is given to the panel as a turn here.
  it("offers Save as knowledge only on an answer the server stored", async () => {
    const save = { name: /save as knowledge/i };
    const show = (turns: readonly Turn[]) => render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns }} />);
    for (const status of ["answered", "partial"] as const) {
      const turn = { role: "assistant" as const, answer: { ...answeredFixture(RUN_ID), status }, progress: [] };
      show([{ ...turn, unsaved: true }]);
      expect(screen.getByText(turn.answer.summary)).toBeTruthy();
      expect(screen.queryByRole("button", save)).toBeNull();
      cleanup();
      show([turn]);
      expect(screen.getByRole("button", save)).toBeTruthy();
      cleanup();
    }
    await deliver(refusedAnswer(RUN_ID, "The documents you may read do not cover this."), false);
    expect(screen.queryByRole("button", save)).toBeNull();
    cleanup();
    show(transcriptTurns(storedHistory(true)));
    expect(screen.getByRole("note")).toBeTruthy();
    expect(screen.queryByRole("button", save)).toBeNull();
  });

  it("shows no controls on a withheld turn", () => {
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: transcriptTurns(storedHistory(true)) }} />);
    expect(screen.getByRole("note")).toBeTruthy();
    expect(screen.queryByRole("group", RATE)).toBeNull();
    expect(screen.queryByRole("button", { name: "Useful" })).toBeNull();
  });

  it("shows no controls on an unavailable turn", () => {
    render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer: null, progress: [], notice: "unavailable" }] }} />);
    // #682 / #666: also the notice for a question still being answered when the page was reloaded.
    expect(screen.getByRole("note").textContent).toBe("No answer is available yet. Reload this page later, or ask again.");
    expect(screen.queryByRole("group", RATE)).toBeNull();
  });

  it("shows no controls while a run is still in flight", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    const base = { runId: RUN_ID, conversationId: CONVERSATION, emittedAt: "2026-11-25T09:00:00.000Z" };
    channel.push({ kind: "progress", event: { ...base, type: "verifying" } } as ChatFrame);
    await waitFor(() => expect(view.container.querySelectorAll('ul[aria-label="Progress"] li')).toHaveLength(1));
    expect(screen.queryByRole("group", RATE)).toBeNull();
    channel.close();
  });

  // #446 ruling, change 2 (FAQ-0030): a wrongful refusal is worth reporting; an outage is not rated.
  it("shows only Incorrect and Suggest correction on a refusal, and no controls on an unavailable answer", async () => {
    await deliver(refusedAnswer(RUN_ID, "The documents you may read do not cover this."));
    const labels = within(screen.getByRole("group", RATE)).getAllByRole("button").map((control) => control.textContent);
    expect(labels).toEqual(["Incorrect", "Suggest correction"]);
    expect(screen.queryByRole("button", { name: /useful|save as knowledge/i })).toBeNull();
    cleanup();
    await deliver({ ...answeredFixture(RUN_ID), status: "partial" });
    expect(screen.getByRole("button", { name: "Useful" })).toBeTruthy();
    cleanup();
    await deliver({ ...refusedAnswer(RUN_ID, "This expert is not available just now."), status: "unavailable", refusalKey: "unavailable" });
    expect(screen.queryByRole("group", RATE)).toBeNull();
  });
});

describe("announcements for assistive technology (WCAG 2.1 SC 4.1.3)", () => {
  // Exactly one polite region, so a missing one fails here by name rather than as a TypeError below.
  function liveRegion(container: HTMLElement): HTMLElement {
    const regions = container.querySelectorAll<HTMLElement>('[aria-live="polite"]');
    expect(regions).toHaveLength(1);
    return regions[0] as HTMLElement;
  }
  const base = { runId: RUN_ID, conversationId: CONVERSATION, emittedAt: "2026-11-25T09:00:00.000Z" };

  function ask(view: { container: HTMLElement }, text: string) {
    fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: text } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
  }

  it("has one polite live region, outside the turns, that is empty until something happens", () => {
    const answer = answeredFixture(RUN_ID);
    const view = render(<ChatPanel experts={EXPERTS} initial={{ conversationId: CONVERSATION, expertKey: "gpr-field-officer", turns: [{ role: "assistant", answer, progress: [] }] }} />);
    const region = liveRegion(view.container);
    // Present before any update, so the update is what gets announced; a stored answer is not news.
    expect(region.textContent).toBe("");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    expect(region.closest("ol")).toBeNull();
    // The error keeps the only `status` role: this region must not be a second one.
    expect(region.getAttribute("role")).toBeNull();
  });

  it("announces the latest progress step, then that the answer arrived, and never the answer's or the question's text", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    const region = liveRegion(view.container);
    ask(view, "Was grid four surveyed twice?");

    channel.push({ kind: "progress", event: { ...base, type: "searching" } } as ChatFrame);
    await waitFor(() => expect(region.textContent).toBe("Progress: Searching the documents you are allowed to read…"));
    channel.push({ kind: "progress", event: { ...base, type: "verifying" } } as ChatFrame);
    await waitFor(() => expect(region.textContent).toBe("Progress: Checking the answer against its sources…"));

    const answer = answeredFixture(RUN_ID);
    channel.push({ kind: "answer", answer, persisted: true });
    channel.close();
    await screen.findByText(answer.summary);
    expect(region.textContent).toBe("The answer has arrived.");
    expect(region.textContent).not.toContain(answer.summary);
    expect(region.textContent).not.toContain("grid four");
  });

  it("says what kind of reply arrived, in fixed words", async () => {
    const replies: Array<[Answer, string]> = [
      [{ ...answeredFixture(RUN_ID), status: "partial" }, "A partial answer has arrived."],
      [refusedAnswer(RUN_ID, "The documents you may read do not cover this."), "A reply has arrived, without an answer."],
      [
        { ...refusedAnswer(RUN_ID, "This expert is not available just now."), status: "unavailable", refusalKey: "unavailable" },
        "A reply has arrived: the assistant is not available just now.",
      ],
    ];
    for (const [answer, words] of replies) {
      const channel = createFrameChannel();
      vi.stubGlobal("fetch", async () => sseResponse(channel).response);
      const view = render(<ChatPanel experts={EXPERTS} />);
      ask(view, "q?");
      channel.push({ kind: "answer", answer, persisted: true });
      channel.close();
      await screen.findByText(answer.summary);
      expect(liveRegion(view.container).textContent).toBe(words);
      cleanup();
    }
  });

  it("leaves an error to the existing status message, and clears the progress it had announced", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatPanel experts={EXPERTS} />);
    const region = liveRegion(view.container);
    ask(view, "q?");
    channel.push({ kind: "progress", event: { ...base, type: "verifying" } } as ChatFrame);
    await waitFor(() => expect(region.textContent).toContain("Checking the answer"));
    channel.close();

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("The connection stopped."));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(region.textContent).toBe("");
  });
});

describe("a failed ask leaves nothing half-shown (audit 2026-12-11)", () => {
  const GENERIC = "The assistant could not answer just now.";

  function askWith(response: () => Response) {
    vi.stubGlobal("fetch", async () => response());
    const view = render(<ChatPanel experts={EXPERTS} />);
    // #659 item 3: the error region is on the page, empty, before anything goes wrong.
    expect(screen.getByRole("status").textContent).toBe("");
    const box = view.container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Was grid four surveyed twice?" } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    return { view, box };
  }

  // #659 item 4: every failure before the stream opens removes both turns and hands the text back,
  // as the JSON-error path does, so asking again does not list the question twice.
  it("a failed response with a stream content type removes both turns and shows the generic error", async () => {
    const { view, box } = askWith(() => new Response("", { status: 500, headers: { "content-type": "text/event-stream" } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(GENERIC));
    expect(view.container.querySelector('ul[aria-label="Progress"]')).toBeNull();
    expect(view.container.querySelectorAll("ol > li")).toHaveLength(0);
    await waitFor(() => expect(box.value).toBe("Was grid four surveyed twice?"));
  });

  it("a stream that cannot be read removes both turns and shows the generic error", async () => {
    const { view, box } = askWith(() => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(GENERIC));
    expect(view.container.querySelector('ul[aria-label="Progress"]')).toBeNull();
    expect(view.container.querySelectorAll("ol > li")).toHaveLength(0);
    await waitFor(() => expect(box.value).toBe("Was grid four surveyed twice?"));
  });

  it("a request that got no response removes both turns and hands the question back", async () => {
    const { view, box } = askWith(() => {
      throw new TypeError("network down");
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("before the assistant confirmed your question"));
    expect(view.container.querySelector('ul[aria-label="Progress"]')).toBeNull();
    expect(view.container.querySelectorAll("ol > li")).toHaveLength(0);
    await waitFor(() => expect(box.value).toBe("Was grid four surveyed twice?"));
  });

  it("a stream that opened and then failed keeps its turn: the server has stored the run", async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("connection reset"));
      },
    });
    const { view } = askWith(() => new Response(failing, { status: 200, headers: { "content-type": "text/event-stream" } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("The answer is still being kept"));
    const items = view.container.querySelectorAll("ol > li");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Was grid four surveyed twice?");
  });
});

describe("a failed ask keeps the typed question (audit 2026-12-21)", () => {
  const TEXT = "Was grid four surveyed twice?";

  function askWith(fetcher: () => Promise<Response>) {
    vi.stubGlobal("fetch", fetcher);
    const view = render(<ChatPanel experts={EXPERTS} />);
    const box = view.container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: TEXT } });
    fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
    return box;
  }

  it("restores the text after a JSON error response", async () => {
    const box = askWith(async () => Response.json({ message: "Too many questions just now." }, { status: 429 }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Too many questions just now."));
    await waitFor(() => expect(box.value).toBe(TEXT));
  });

  it("restores the text after a non-ok stream response", async () => {
    const box = askWith(async () => new Response("", { status: 500, headers: { "content-type": "text/event-stream" } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
    await waitFor(() => expect(box.value).toBe(TEXT));
  });

  it("restores the text after a stream that cannot be read", async () => {
    const box = askWith(async () => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
    await waitFor(() => expect(box.value).toBe(TEXT));
  });

  it("restores the text when the request itself fails", async () => {
    const box = askWith(async () => {
      throw new TypeError("network down");
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
    await waitFor(() => expect(box.value).toBe(TEXT));
  });

  it("does not restore the text once the stream had opened: the server has stored it", async () => {
    const channel = createFrameChannel();
    const box = askWith(async () => sseResponse(channel).response);
    channel.close();
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("The connection stopped."));
    expect(box.value).toBe("");
  });

  it("does not restore the text when the opened stream then fails: the server has stored it", async () => {
    // Reaches the catch with the stream confirmed, which the clean close above never does.
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("connection reset"));
      },
    });
    const box = askWith(async () => new Response(failing, { status: 200, headers: { "content-type": "text/event-stream" } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("The answer is still being kept"));
    expect(box.value).toBe("");
  });
});

describe("a question longer than search accepts (#681)", () => {
  const LIMIT = 2000;
  const MESSAGE = "Your question is too long. Shorten it to 2,000 characters or fewer.";

  function panel() {
    const fetched = vi.fn(async () => sseResponse(createFrameChannel()).response);
    vi.stubGlobal("fetch", fetched);
    const view = render(<ChatPanel experts={EXPERTS} maxQuestionChars={LIMIT} />);
    const box = screen.getByRole("textbox", { name: "Question" }) as HTMLTextAreaElement;
    const button = screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement;
    const form = view.container.querySelector("form") as HTMLFormElement;
    return { fetched, box, button, form, type: (value: string) => fireEvent.change(box, { target: { value } }) };
  }

  it("shows no count and asks a question of exactly the limit, not counting space around it", async () => {
    const { fetched, box, button, type } = panel();
    type(` ${"x".repeat(LIMIT)}\n`);
    expect(screen.queryByText(/of 2,000 characters/)).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
    expect(box.getAttribute("aria-invalid")).toBeNull();
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
  });

  it("keeps the whole pasted text, shows the count and turns Ask off", () => {
    const { box, button, type } = panel();
    const pasted = `${"x".repeat(40_000)} end`;
    type(pasted);
    expect(box.value).toBe(pasted);
    // The browser applies `maxlength` to a paste by cutting it, and jsdom does not, so pin its absence.
    expect(box.hasAttribute("maxlength")).toBe(false);
    expect(screen.getByText("40,004 of 2,000 characters")).toBeTruthy();
    expect(button.disabled).toBe(true);
  });

  it("sends nothing when the form is submitted without the button", () => {
    const { fetched, box, form, type } = panel();
    type("x".repeat(LIMIT + 1));
    fireEvent.submit(form);
    expect(fetched).not.toHaveBeenCalled();
    expect(box.value).toHaveLength(LIMIT + 1);
  });

  it("announces the limit in fixed words, not a new count for each key, and ties both to the box", () => {
    const { box, button, type } = panel();
    type("x".repeat(LIMIT + 1));
    expect(screen.getByRole("status").textContent).toBe(MESSAGE);
    type("x".repeat(LIMIT + 2));
    expect(screen.getByRole("status").textContent).toBe(MESSAGE);
    const count = screen.getByText("2,002 of 2,000 characters");
    expect(count.closest('[role="status"], [aria-live]')).toBeNull();
    expect(box.getAttribute("aria-invalid")).toBe("true");
    const described = (box.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual([MESSAGE, "2,002 of 2,000 characters"]);

    type("x".repeat(LIMIT));
    expect(screen.getByRole("status").textContent).toBe("");
    expect(box.hasAttribute("aria-describedby")).toBe(false);
    expect(button.disabled).toBe(false);
  });
});
