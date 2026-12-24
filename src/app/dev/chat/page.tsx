import { notFound } from "next/navigation";

import { ChatWorkspace } from "@/app/(tenant)/chat/chat-workspace";
import styles from "@/app/(tenant)/chat/chat.module.css";
import { company1Customer, company1Powered, terraoiBrand } from "@/components/auth/fixtures";
import type { SignInBrand } from "@/components/auth/types";
import { CUSTOMER_HOST } from "@/components/brand/customer-mode-fixtures";
import { TenantShell } from "@/components/tenant-shell/tenant-shell";
import { answeredFixture, RUN_ID } from "@/platform/chat/chat-fixtures";
import type { ConversationHistory, StoredConversation } from "@/platform/chat/store";
import { transcriptTurns } from "@/platform/chat/transcript";
import { MAX_QUERY_CHARS } from "@/platform/retrieval/search-corpus";

// Design preview of the tenant chat page in one brand mode, `?mode=terraoi|powered|customer` (#454),
// for captures at phone and desktop widths. `/chat` itself needs a signed-in tenant and a database;
// this renders the same shell, heading and workspace from fixtures. Development only: every other
// environment gets a 404, so fixtures never ship as a page.

const MODES = new Map<string, SignInBrand>([
  ["terraoi", terraoiBrand],
  ["powered", company1Powered],
  ["customer", company1Customer],
]);

const EXPERT = "gpr-field-officer";
const CONVERSATION = "4c000000-0000-4000-8000-0000000000c1";

const CONVERSATIONS: StoredConversation[] = [
  {
    id: CONVERSATION,
    expertKey: EXPERT,
    projectId: null,
    status: "open",
    createdAt: "2026-11-25 09:00:00+00",
    lastActivityAt: "2026-11-25 09:05:00+00",
  },
  {
    id: "4c000000-0000-4000-8000-0000000000c2",
    expertKey: EXPERT,
    projectId: null,
    status: "open",
    createdAt: "2026-11-24 14:00:00+00",
    lastActivityAt: "2026-11-24 14:10:00+00",
  },
];

function history(): ConversationHistory {
  const answer = answeredFixture(RUN_ID);
  return {
    conversation: CONVERSATIONS[0]!,
    messages: [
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
          withheld: false,
          answer,
        },
      },
    ],
  };
}

export default async function DevChatPage({
  searchParams,
}: {
  searchParams: Promise<{ mode?: string | string[] }>;
}) {
  if (process.env.NODE_ENV !== "development") notFound();

  const { mode } = await searchParams;
  const brand = (typeof mode === "string" ? MODES.get(mode) : undefined) ?? terraoiBrand;

  return (
    <TenantShell brand={brand} host={CUSTOMER_HOST}>
      <section className={styles.page} aria-labelledby="chat-heading">
        <h1 id="chat-heading" className={styles.heading}>
          Assistant
        </h1>
        <p className={styles.subheading}>
          Ask about the documents your workspace has made available to you. Answers arrive only after
          they have been checked against those documents.
        </p>
        <ChatWorkspace
          conversations={CONVERSATIONS}
          experts={[{ key: EXPERT, label: EXPERT }]}
          notice={null}
          maxQuestionChars={MAX_QUERY_CHARS}
          initial={{ conversationId: CONVERSATION, expertKey: EXPERT, turns: transcriptTurns(history()) }}
        />
      </section>
    </TenantShell>
  );
}
