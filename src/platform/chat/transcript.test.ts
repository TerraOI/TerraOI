import { describe, expect, it } from "vitest";

import { CONVERSATION_ID, RUN_ID } from "./chat-fixtures";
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
