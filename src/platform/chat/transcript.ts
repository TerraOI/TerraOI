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

type Message = ConversationHistory["messages"][number];
type AssistantTurn = Extract<Turn, { role: "assistant" }>;

/**
 * Turns a stored transcript (`chat_load_conversation_v1`) into what the chat panel renders (T-203).
 * Pure: the answer objects are the ones the store already validated against the `Answer` contract.
 *
 * Assistant `bodyText` is never passed on. It was written from sources the reader may no longer read
 * (a withheld run, ADR-0009 / #218) or before verification finished (§9.3), so the panel shows a fixed
 * notice instead. Only a run's verified `answer` is ever rendered.
 *
 * Questions keep their `seq` order and each is followed by its own answers, or by the `unavailable`
 * notice if it has none (#679). The assistant row is written only when its run completes, so a run
 * still in flight, or one that never finished, has none.
 */
export function transcriptTurns(history: ConversationHistory): Turn[] {
  const messages = [...history.messages].sort((a, b) => a.seq - b.seq);
  const answers = new Map<string, Message[]>(
    messages.filter((message) => message.role === "user").map((question) => [question.id, []]),
  );
  for (const message of messages) {
    if (message.role === "user") continue;
    const own = answers.get(message.run?.userMessageId ?? "");
    // One answer that cannot be paired leaves the whole history unpaired, so that none is dropped.
    if (own === undefined) return seqOrderTurns(messages);
    own.push(message);
  }
  return messages
    .filter((message) => message.role === "user")
    .flatMap((question) => {
      const own = answers.get(question.id) ?? [];
      return [userTurn(question), ...(own.length > 0 ? own.map(assistantTurn) : [unavailableTurn()])];
    });
}

/** Stored order, for a history whose answers do not all name a question in it. */
function seqOrderTurns(messages: Message[]): Turn[] {
  const turns = messages.map((message) => (message.role === "user" ? userTurn(message) : assistantTurn(message)));
  // Only the last question: overlapping questions can be stored out of order, so without the pairing an
  // earlier gap does not say which question went unanswered.
  if (turns.at(-1)?.role === "user") turns.push(unavailableTurn());
  return turns;
}

function userTurn(message: Extract<Message, { role: "user" }>): Turn {
  return { role: "user", text: message.bodyText };
}

function assistantTurn({ run }: Message): AssistantTurn {
  if (run !== null && run.withheld) return { role: "assistant", answer: null, progress: [], notice: "withheld" };
  if (run !== null && run.answer !== null) return { role: "assistant", answer: run.answer, progress: [] };
  // A run with no answer, or a message with no run: no verified answer exists, so no text is shown.
  return unavailableTurn();
}

function unavailableTurn(): AssistantTurn {
  return { role: "assistant", answer: null, progress: [], notice: "unavailable" };
}
