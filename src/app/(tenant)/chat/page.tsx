import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { chatEnv, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { chatHistoryStore, readChatHistory } from "@/platform/chat/conversation-list";
import { chatPickerCatalog, readExpertPicker } from "@/platform/chat/expert-picker";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { transcriptTurns } from "@/platform/chat/transcript";
import { MAX_QUERY_CHARS } from "@/platform/retrieval/search-corpus";

import { ChatWorkspace } from "./chat-workspace";
import styles from "./chat.module.css";

// The tenant chat surface (plan §9.1, F17, F22). `/chat` is inside the `(tenant)` route group, so the
// host decides whose workspace this is and a signed-out or non-member visitor never sees another
// tenant's surface — the same rule every other tenant page follows (ADR-0006 rule 2: a page reads the
// routed host only through `pageRoutedHost`, with no `Host` fallback and no default tenant).
//
// This page renders no answer and no history of its own: the transcript comes from the server's stored
// rows on the next read, and the panel below only ever displays what the `/api/chat` stream delivers.
//
// #173's tenant shell already wraps `(tenant)` pages in `<main>`; this page uses `<section>` so the
// document keeps a single main landmark (Round-2 B6 / #173 Round-2 N13).

export const dynamic = "force-dynamic";

export default async function ChatPage({
  searchParams,
}: {
  searchParams?: Promise<{ c?: string | string[] }>;
} = {}) {
  const pageHeaders = await headers();
  const env = chatEnv();
  const state = await readChatPageState(pageHeaders, env, DEV_HOST_OPTIONS);
  const params = (await searchParams) ?? {};
  const requested = typeof params.c === "string" ? params.c : null;

  if (state.kind === "blocked") {
    // `/` on a live tenant lands here, so a visitor without a session goes on to sign in, as `/forms`
    // and `/admin` send them (#530). `/login` never redirects without a session, so this cannot loop.
    if (state.reason === "no_session") redirect(LOGIN_PATH);

    // One safe sentence, chosen by the merged tenancy resolver: it names no tenant, no host and no
    // role, so this page cannot be used to probe which workspaces exist (SAFE_FAILURE_MESSAGE, §8.2).
    return (
      <section className={styles.page} aria-labelledby="chat-heading">
        <h1 id="chat-heading" className={styles.heading}>
          Assistant
        </h1>
        <p className={styles.notice} role="status">
          {state.message}
        </p>
      </section>
    );
  }

  // T-117 PR-8 (#297 D-11(a)): the experts this employee may choose, read with their own token and
  // checked against this page's context. A list that cannot be read is an empty picker.
  // F17 (T-203): the caller's own history and, if asked for, one transcript, read with the user's own
  // token through the same store the chat route writes with. Nothing here is built in the browser.
  // The two reads do not depend on each other, so they run together (#795 N2).
  const [experts, history] = await Promise.all([
    readExpertPicker(chatPickerCatalog(state.accessToken, env), state.context),
    readChatHistory(chatHistoryStore(state.accessToken, env), state.context, { conversationId: requested }),
  ]);
  const initial =
    history.active === null
      ? undefined
      : {
          conversationId: history.active.conversation.id,
          expertKey: history.active.conversation.expertKey,
          turns: transcriptTurns(history.active),
        };

  return (
    <section className={styles.page} aria-labelledby="chat-heading">
      <h1 id="chat-heading" className={styles.heading}>
        Assistant
      </h1>
      <p className={styles.subheading}>
        Ask about the documents your workspace has made available to you. Answers arrive only after
        they have been checked against those documents.
      </p>
      <ChatWorkspace
        conversations={history.conversations}
        experts={experts}
        notice={history.notice}
        initial={initial}
        maxQuestionChars={MAX_QUERY_CHARS}
      />
    </section>
  );
}
