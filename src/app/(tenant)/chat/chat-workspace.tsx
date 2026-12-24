"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";

import type { StoredConversation } from "@/platform/chat/store";

import { ChatPanel, type ChatPanelProps } from "./chat-panel";
import styles from "./chat.module.css";
import { ConversationHistory } from "./history";

/**
 * The history list beside the chat panel, and the one thing they share: when the panel starts over.
 *
 * Opening a stored conversation changes the address, the server sends that conversation, and the
 * panel's key changes with its id. "New conversation" is different when no conversation is open:
 * its link goes to the address the employee is already on, so the server's output is the same and
 * the key would be too. The panel would keep its turns and its conversation id. So the link also
 * counts here, and the count is part of the key of a panel that has no stored conversation.
 *
 * It holds no transcript and no conversation id of its own: those come from the server (F17).
 *
 * The history list is server-rendered too, so a conversation started here appears only when the
 * server renders again (#659). Once an answer is delivered the run is stored, and the workspace asks
 * for that render. The panel's key is unchanged by it, so the panel keeps its turns.
 */
export function ChatWorkspace({
  conversations,
  experts,
  notice,
  initial,
  maxQuestionChars,
}: {
  conversations: readonly StoredConversation[];
  experts: ChatPanelProps["experts"];
  /** One safe sentence when the list or the transcript could not be shown. */
  notice: string | null;
  initial?: ChatPanelProps["initial"];
  /** The longest question the server takes; required here so a page cannot leave it out. */
  maxQuestionChars: number;
}) {
  const [started, setStarted] = useState(0);
  const activeId = initial?.conversationId ?? null;
  const router = useRouter();
  const refreshHistory = useCallback(() => router.refresh(), [router]);
  return (
    <div className={styles.layout}>
      <ConversationHistory
        conversations={conversations}
        activeId={activeId}
        onNewConversation={() => setStarted((count) => count + 1)}
      />
      <div>
        {notice !== null && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        <ChatPanel
          key={activeId ?? `new-${started}`}
          experts={experts}
          initial={initial}
          maxQuestionChars={maxQuestionChars}
          onAnswerDelivered={refreshHistory}
        />
      </div>
    </div>
  );
}
