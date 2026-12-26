import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import styles from "@/components/auth/sign-in.module.css";
import { buildIdentityPorts } from "@/platform/identity/adapters";
import { ACCOUNT_PATH, buildDisplayNameView, type DisplayNameOutcome } from "@/platform/identity/display-name";
import { LOGIN_PATH } from "@/platform/identity/http-response";

import { adminEnv, adminPageRequest } from "../admin/runtime";

export const dynamic = "force-dynamic";

const OUTCOME_COPY: Record<DisplayNameOutcome, string> = {
  saved: "Your name was saved.",
  invalid: "Enter a name of 1 to 120 characters, on one line.",
  unavailable: "The service is temporarily unavailable. Your name was not saved. Try again later.",
};

/**
 * A member's own account page (#878). Its one setting is the display name. Someone who has just joined by
 * invitation is asked for it here once and can skip it. The rules are in `platform/identity/display-name.ts`.
 */
export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ joined?: string; outcome?: string }>;
}) {
  const params = await searchParams;
  const view = await buildDisplayNameView({
    request: adminPageRequest(await headers(), ACCOUNT_PATH),
    ports: buildIdentityPorts(adminEnv()),
    joined: params.joined,
    outcome: params.outcome,
  });
  if (view.kind === "redirect") redirect(view.response.headers.get("location") ?? LOGIN_PATH);
  if (view.kind === "unavailable") {
    return (
      <section>
        <h1>Your account</h1>
        <p role="status">The service is temporarily unavailable. Try again later.</p>
      </section>
    );
  }
  return (
    <section>
      <h1>{view.joined ? "Welcome. What is your name?" : "Your account"}</h1>
      <p id="display-name-help">
        Co-workers who review the knowledge you submit see this name. If you leave it out, they see an id.
        If you belong to more than one workspace, all of them show the same name.
      </p>
      {view.outcome !== null ? <p role="status">{OUTCOME_COPY[view.outcome]}</p> : null}
      <form method="post" action="/auth/display-name" className={styles.form}>
        <input type="hidden" name="csrf_token" value={view.csrfToken} />
        {view.joined ? <input type="hidden" name="joined" value="1" /> : null}
        <div className={styles.field}>
          <label className={styles.label} htmlFor="display-name">
            Your name
          </label>
          <input
            id="display-name"
            className={styles.input}
            name="display_name"
            type="text"
            autoComplete="name"
            maxLength={120}
            defaultValue={view.name ?? ""}
            aria-describedby="display-name-help"
            required
          />
        </div>
        <button type="submit" className={styles.primary}>
          Save name
        </button>
      </form>
      {view.joined ? <Link href="/">Skip for now</Link> : null}
    </section>
  );
}
