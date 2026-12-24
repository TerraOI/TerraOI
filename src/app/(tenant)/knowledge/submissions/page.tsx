import { headers } from "next/headers";
import { redirect } from "next/navigation";

import formStyles from "@/components/forms/forms.module.css";
import { OwnSubmissions } from "@/components/knowledge/own-submissions";
import { SubmissionQueue } from "@/components/knowledge/submission-queue";
import type { TenantContext } from "@/contracts/tenant-context";
import { chatEnv, chatPostgrestBase, DEV_HOST_OPTIONS, readChatPageState } from "@/platform/chat/adapters";
import { LOGIN_PATH } from "@/platform/identity/http-response";
import { listKnowledgeSubmissions, type SubmissionListOutcome } from "@/platform/knowledge/submission-list";
import { listKnowledgeSubmissionNames, type KnowledgeSubmissionNames } from "@/platform/knowledge/submission-names";

export const dynamic = "force-dynamic";

/** Says "same member of the same organisation" to the browser without naming either. */
async function ownerKey(context: TenantContext): Promise<string> {
  const input = new TextEncoder().encode(`submission-queue:${context.organisationId}:${context.userId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * T-302 knowledge submissions: the review queue and the member's own submissions, through the list read
 * of ADR-0017. The organisation comes from the routed host plus membership (ADR-0006 rule 2) and both
 * reads run with the user's own token. The server decides the rows; an empty queue is its answer both
 * for "nothing waiting" and for "may not review", so the page does not claim to know which.
 *
 * An outage of the session or membership read keeps the same tree with both lists failed: a re-read
 * must not unmount the queue, which holds the reviewer's typed reasons. Every other refusal is an
 * answer about this visitor, so it replaces the page and nothing of the lists stays.
 */
export default async function KnowledgeSubmissionsPage() {
  const env = chatEnv();
  const state = await readChatPageState(await headers(), env, DEV_HOST_OPTIONS);

  let review: SubmissionListOutcome;
  let own: SubmissionListOutcome;
  let reviewNames: KnowledgeSubmissionNames[] | undefined;
  let ownNames: KnowledgeSubmissionNames[] | undefined;
  let owner: string | null = null;
  if (state.kind === "ready") {
    owner = await ownerKey(state.context);
    const deps = { postgrestBaseUrl: chatPostgrestBase(env), publishableKey: env.SUPABASE_ANON_KEY };
    // An empty token is refused by `withTenantRpc` with no request, and shows as a failed read.
    const caller = { context: state.context, accessToken: state.accessToken ?? "" };
    const [reviewList, ownList, reviewNamed, ownNamed] = await Promise.all([
      listKnowledgeSubmissions({ ...caller, scope: "review" }, deps),
      listKnowledgeSubmissions({ ...caller, scope: "own" }, deps),
      listKnowledgeSubmissionNames({ ...caller, scope: "review" }, deps),
      listKnowledgeSubmissionNames({ ...caller, scope: "own" }, deps),
    ]);
    review = reviewList;
    own = ownList;
    // A failed names read leaves the list as it was: ids, and no title.
    reviewNames = reviewNamed.ok ? reviewNamed.names : undefined;
    ownNames = ownNamed.ok ? ownNamed.names : undefined;
  } else if (state.reason === "backend_failure") {
    review = own = { ok: false, kind: "backend_failure", message: state.message };
  } else {
    if (state.reason === "no_session") redirect(LOGIN_PATH);
    return (
      <section aria-labelledby="submissions-heading">
        <h1 id="submissions-heading">Knowledge submissions</h1>
        <p role="status">{state.message}</p>
      </section>
    );
  }

  return (
    <div>
      <header className={formStyles.header}>
        <h1 className={formStyles.title}>Knowledge submissions</h1>
        <p className={formStyles.subtitle}>Text that members proposed as company knowledge.</p>
      </header>
      <SubmissionQueue load={review} owner={owner} names={reviewNames} />
      <OwnSubmissions load={own} names={ownNames} />
    </div>
  );
}
