import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

import formStyles from "@/components/forms/forms.module.css";
import { DocumentUpload } from "@/components/knowledge/document-upload";
import { chatEnv, chatPostgrestBase, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { listUploadCollections } from "@/platform/knowledge/document-lists";

export const dynamic = "force-dynamic";

function Page({ children }: { children: ReactNode }) {
  return (
    <div className={formStyles.container}>
      <header className={formStyles.header}>
        <h1 className={formStyles.title}>Add a document</h1>
        <p className={formStyles.subtitle}>A reviewer checks a document before answers can use it.</p>
      </header>
      {children}
    </div>
  );
}

/**
 * T-205 upload page (#554). The organisation comes from the routed host plus membership (ADR-0006
 * rule 2), and the list is read with the member's own token, so the page can offer only what the
 * database says this member may upload into.
 */
export default async function DocumentUploadPage() {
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
  const list = await listUploadCollections(
    { context: state.context, accessToken: state.accessToken ?? "" },
    { postgrestBaseUrl: chatPostgrestBase(env), publishableKey: env.SUPABASE_ANON_KEY },
  );
  if (!list.ok && list.reason === "unavailable") {
    return (
      <Page>
        <p role="status">The service is temporarily unavailable. Reload the page to try again.</p>
      </Page>
    );
  }
  if (!list.ok || list.collections.length === 0) {
    return (
      <Page>
        <p role="status">
          You do not have permission to add documents to any collection. Ask a workspace admin for access.
        </p>
      </Page>
    );
  }
  return (
    <Page>
      <DocumentUpload collections={list.collections} />
    </Page>
  );
}
