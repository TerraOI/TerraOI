import type { TenantContext } from "@/contracts/tenant-context";
import type { AuthorizedHistoryTurn } from "@/platform/agents/condense";

import type { ChatStore } from "./store";

/** How many earlier messages the search rewrite reads: about three questions with their answers. */
export const HISTORY_TURNS = 6;

/**
 * The last messages before this question, for the search rewrite only (F17, F30), or `null` when they
 * cannot be read. They come from the database, never from the request, and `chat_load_conversation_v1`
 * returns a conversation only to the person who holds it. A withheld answer has no text there (#555),
 * so it is left out.
 */
export async function turnsBefore(
  context: TenantContext,
  store: Pick<ChatStore, "loadConversation">,
  question: { conversationId: string; userMessageId: string },
): Promise<AuthorizedHistoryTurn[] | null> {
  let loaded: Awaited<ReturnType<ChatStore["loadConversation"]>>;
  try {
    loaded = await store.loadConversation(context, { conversationId: question.conversationId });
  } catch {
    return null;
  }
  if (!loaded.ok) return null;
  const { messages } = loaded.value;
  const asked = messages.find((message) => message.id === question.userMessageId);
  if (asked === undefined) return null;
  return messages
    .filter((message) => message.seq < asked.seq)
    .sort((a, b) => a.seq - b.seq)
    .flatMap(({ role, bodyText, dataClass }) =>
      bodyText === null ? [] : [{ role, text: bodyText, dataClass, conversationUserId: context.userId }],
    )
    .slice(-HISTORY_TURNS);
}
