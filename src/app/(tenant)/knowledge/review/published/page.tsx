import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { z } from "zod";

import formStyles from "@/components/forms/forms.module.css";
import { PublishedDocuments } from "@/components/knowledge/document-published";
import { chatEnv, chatPostgrestBase, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { listPublishedSources } from "@/platform/knowledge/document-lists";

export const dynamic = "force-dynamic";

const PATH = "/knowledge/review/published";

function Page({ children }: { children: ReactNode }) {
  return (
    <div className={formStyles.container}>
      <header className={formStyles.header}>
        <Link className={formStyles.backLink} href="/knowledge/review">
          Back to documents waiting for review
        </Link>
        <h1 className={formStyles.title}>Published documents</h1>
        <p className={formStyles.subtitle}>
          Say what kind of source each document is. That keeps the document published and does not change who can
          read it. Revoke a document that should no longer be used.
        </p>
      </header>
      {children}
    </div>
  );
}

/** T-217 (#708). The organisation comes from the routed host plus membership; the read runs with the reviewer's token. */
export default async function PublishedDocumentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const env = chatEnv();
  const state = await readChatPageState(await headers(), env, DEV_HOST_OPTIONS);
  if (state.kind === "blocked") {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return (
      <Page>
        <p role="status">{state.message}</p>
      </Page>
    );
  }

  // Anything but one id is the first page.
  const before = z.uuid().safeParse((await searchParams).before).data ?? null;
  const read = await listPublishedSources(
    { context: state.context, accessToken: state.accessToken ?? "" },
    before,
    { postgrestBaseUrl: chatPostgrestBase(env), publishableKey: env.SUPABASE_ANON_KEY },
  );
  if (!read.ok) {
    return (
      <Page>
        <p role="status">
          {read.reason === "not_permitted"
            ? "You do not have permission to review documents. Ask a workspace admin for access."
            : "The service is temporarily unavailable. Reload the page to try again."}
        </p>
      </Page>
    );
  }
  const last = read.items.at(-1);
  return (
    <Page>
      <PublishedDocuments items={read.items} />
      <nav className={formStyles.actions} aria-label="Pages of published documents">
        {before === null ? null : <Link href={PATH}>Newest documents</Link>}
        {read.hasMore && last ? <Link href={`${PATH}?before=${last.sourceVersionId}`}>Older documents</Link> : null}
      </nav>
    </Page>
  );
}
