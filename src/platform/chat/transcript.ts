import type { Answer } from "@/contracts/answer";
import type { ProgressEvent } from "@/contracts/chat";

import type { ConversationHistory } from "./store";

/**
 * One turn as the chat panel renders it, live or resumed. An assistant turn shows only a verified
 * `answer`; with none, `notice` says why: `withheld` when its cited sources are no longer readable
 * (T-213 / T-214), `unavailable` when the run never produced one. Never stored text.
 */
export type Turn =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      answer: Answer | null;
      progress: ProgressEvent[];
      notice?: "withheld" | "unavailable";
      /** A live refusal the server could not save (#682): shown, but its run cannot be rated. */
      unsaved?: true;
    };

/**
 * Turns a stored transcript (`chat_load_conversation_v1`) into what the chat panel renders (T-203).
 * Pure: the answer objects are the ones the store already validated against the `Answer` contract.
 *
 * Assistant `bodyText` is never passed on. It was written from sources the reader may no longer read
 * (a withheld run, ADR-0009 / #218) or before verification finished (§9.3), so the panel shows a fixed
 * notice instead. Only a run's verified `answer` is ever rendered.
 */
export function transcriptTurns(history: ConversationHistory): Turn[] {
  const turns: Turn[] = [];
  for (const message of [...history.messages].sort((a, b) => a.seq - b.seq)) {
    if (message.role === "user") {
      turns.push({ role: "user", text: message.bodyText });
      continue;
    }
    const run = message.run;
    if (run !== null && run.withheld) {
      turns.push({ role: "assistant", answer: null, progress: [], notice: "withheld" });
    } else if (run !== null && run.answer !== null) {
      turns.push({ role: "assistant", answer: run.answer, progress: [] });
    } else {
      // A run with no answer, or a message with no run: no verified answer exists, so no text is shown.
      turns.push({ role: "assistant", answer: null, progress: [], notice: "unavailable" });
    }
  }
  // The assistant row is written only when its run completes, so a run still in flight, or one that
  // never finished, leaves the question last. Only the last: overlapping questions can be stored out of
  // order, so an earlier gap does not say which question went unanswered.
  if (turns.at(-1)?.role === "user") {
    turns.push({ role: "assistant", answer: null, progress: [], notice: "unavailable" });
  }
  return turns;
}
