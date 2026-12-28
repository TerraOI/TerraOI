import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

import formStyles from "@/components/forms/forms.module.css";
import { DocumentReview } from "@/components/knowledge/document-review";
import { chatEnv, chatPostgrestBase, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { listReviewQueue } from "@/platform/knowledge/document-lists";

export const dynamic = "force-dynamic";

function Page({ children }: { children: ReactNode }) {
  return (
    <div className={formStyles.container}>
      <header className={formStyles.header}>
        <h1 className={formStyles.title}>Review documents</h1>
        <p className={formStyles.subtitle}>Answers can use a document only after it is approved and published.</p>
        <Link href="/knowledge/review/published">Published documents</Link>
      </header>
      {children}
    </div>
  );
}

/**
 * T-205 review page (#554). The organisation comes from the routed host plus membership (ADR-0006
 * rule 2), and the queue is read with the reviewer's own token.
 */
export default async function DocumentReviewPage() {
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

  // An empty token is refused by `withTenantRpc` with no request, and shows as an outage.
  const queue = await listReviewQueue(
    { context: state.context, accessToken: state.accessToken ?? "" },
    { postgrestBaseUrl: chatPostgrestBase(env), publishableKey: env.SUPABASE_ANON_KEY },
  );
  return (
    <Page>
      {queue.ok ? (
        <DocumentReview items={queue.items} hasMore={queue.hasMore} />
      ) : (
        <p role="status">
          {queue.reason === "not_permitted"
            ? "You do not have permission to review documents. Ask a workspace admin for access."
            : "The service is temporarily unavailable. Reload the page to try again."}
        </p>
      )}
    </Page>
  );
}
