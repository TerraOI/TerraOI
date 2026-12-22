import { describe, expect, it } from "vitest";

import { answeredFixture, CONVERSATION_ID, RUN_ID } from "./chat-fixtures";
import type { ConversationHistory } from "./store";
import { transcriptTurns } from "./transcript";

/**
 * `chat_complete_run_v1` inserts the assistant message, so a question whose run never
 * completed is stored with no assistant row after it. All text here is synthetic.
 */

type Message = ConversationHistory["messages"][number];

function message(seq: number, role: Message["role"], bodyText: string, run: Message["run"] = null): Message {
  return {
    id: `4c000000-0000-4000-8000-00000000000${seq}`,
    seq,
    role,
    bodyText,
    dataClass: "internal",
    createdAt: "2026-11-25 09:00:00+00",
    runId: run?.id ?? null,
    run,
  };
}

const WITHHELD_RUN: NonNullable<Message["run"]> = {
  id: RUN_ID,
  status: "answered",
  answerStatus: "answered",
  dataClass: "internal",
  policyRevision: 1,
  expertVersions: [],
  corpusGenerations: [],
  asOf: "2026-11-25 09:05:00+00",
  withheld: true,
  answer: null,
};

function history(messages: Message[]): ConversationHistory {
  return {
    conversation: {
      id: CONVERSATION_ID,
      expertKey: "gpr-field-officer",
      projectId: null,
      status: "open",
      createdAt: "2026-11-25 09:00:00+00",
      lastActivityAt: "2026-11-25 09:00:00+00",
    },
    messages,
  };
}

const UNAVAILABLE = { role: "assistant", answer: null, progress: [], notice: "unavailable" };

describe("transcriptTurns: a question with no stored reply", () => {
  it("puts the fixed notice under a last question whose run never completed", () => {
    expect(transcriptTurns(history([message(1, "user", "First question?")]))).toEqual([
      { role: "user", text: "First question?" },
      UNAVAILABLE,
    ]);
  });

  it("decides the last turn by seq, not by the order the rows arrived in", () => {
    const turns = transcriptTurns(
      history([
        message(3, "user", "Second question?"),
        message(1, "user", "First question?"),
        message(2, "assistant", "stored text", WITHHELD_RUN),
      ]),
    );
    expect(turns).toEqual([
      { role: "user", text: "First question?" },
      { role: "assistant", answer: null, progress: [], notice: "withheld" },
      { role: "user", text: "Second question?" },
      UNAVAILABLE,
    ]);
  });

  it("adds nothing for an earlier gap, which overlapping questions can produce", () => {
    const turns = transcriptTurns(
      history([
        message(1, "user", "First question?"),
        message(2, "user", "Second question?"),
        message(3, "assistant", "stored text", WITHHELD_RUN),
      ]),
    );
    expect(turns.map((turn) => turn.role)).toEqual(["user", "user", "assistant"]);
  });

  it("keeps an empty history empty", () => {
    expect(transcriptTurns(history([]))).toEqual([]);
  });
});

const QUESTION_1 = message(1, "user", "First question?");
const QUESTION_2 = message(2, "user", "Second question?");
const Q1 = { role: "user", text: "First question?" };
const Q2 = { role: "user", text: "Second question?" };
const WITHHELD = { role: "assistant", answer: null, progress: [], notice: "withheld" };

/** An answer row whose run names the question that started it (#679). Summaries tell them apart. */
function answerTo(seq: number, userMessageId: string | null, summary: string): Message {
  const answer = { ...answeredFixture(RUN_ID), summary };
  return message(seq, "assistant", "stored text", { ...WITHHELD_RUN, withheld: false, answer, userMessageId });
}

const shown = (summary: string) => ({ role: "assistant", answer: { ...answeredFixture(RUN_ID), summary }, progress: [] });

describe("transcriptTurns: each answer under its own question (#679)", () => {
  it("renders Q1, Q2, A2, A1 as Q1, A1, Q2, A2", () => {
    const turns = transcriptTurns(
      history([QUESTION_1, QUESTION_2, answerTo(3, QUESTION_2.id, "Second."), answerTo(4, QUESTION_1.id, "First.")]),
    );
    expect(turns).toEqual([Q1, shown("First."), Q2, shown("Second.")]);
  });

  it("keeps several answers to one question in seq order", () => {
    const turns = transcriptTurns(
      history([answerTo(4, QUESTION_1.id, "Later."), QUESTION_1, QUESTION_2, answerTo(3, QUESTION_1.id, "Earlier.")]),
    );
    expect(turns).toEqual([Q1, shown("Earlier."), shown("Later."), Q2, UNAVAILABLE]);
  });

  it("puts the notice under an unanswered question between answered ones", () => {
    const question3 = message(3, "user", "Third question?");
    const turns = transcriptTurns(
      history([
        QUESTION_1,
        QUESTION_2,
        question3,
        answerTo(4, question3.id, "Third."),
        answerTo(5, QUESTION_1.id, "First."),
      ]),
    );
    expect(turns).toEqual([
      Q1,
      shown("First."),
      Q2,
      UNAVAILABLE,
      { role: "user", text: "Third question?" },
      shown("Third."),
    ]);
  });

  it("keeps a withheld answer under its own question, still as a notice", () => {
    const withheld = message(4, "assistant", "stored text", { ...WITHHELD_RUN, userMessageId: QUESTION_1.id });
    const turns = transcriptTurns(
      history([QUESTION_1, QUESTION_2, answerTo(3, QUESTION_2.id, "Second."), withheld]),
    );
    expect(turns).toEqual([Q1, WITHHELD, Q2, shown("Second.")]);
  });

  it("renders a history without the key in seq order, with only the last-question notice", () => {
    const turns = transcriptTurns(
      history([
        QUESTION_1,
        QUESTION_2,
        message(3, "assistant", "stored text", WITHHELD_RUN),
        message(4, "user", "Third question?"),
      ]),
    );
    expect(turns).toEqual([Q1, Q2, WITHHELD, { role: "user", text: "Third question?" }, UNAVAILABLE]);
  });

  it.each([
    ["a null question id", answerTo(4, null, "Unpaired.")],
    ["a question not in the history", answerTo(4, "4c000000-0000-4000-8000-000000000009", "Unpaired.")],
    ["the id of a row that is not a question", answerTo(4, "4c000000-0000-4000-8000-000000000003", "Unpaired.")],
  ])("shows an answer with %s, keeping the whole history in seq order", (_name, unpaired) => {
    // The other answer is pairable and out of order: the fallback must not move it either.
    const turns = transcriptTurns(
      history([QUESTION_1, QUESTION_2, answerTo(3, QUESTION_2.id, "Second."), unpaired]),
    );
    expect(turns).toEqual([Q1, Q2, shown("Second."), shown("Unpaired.")]);
  });
});
