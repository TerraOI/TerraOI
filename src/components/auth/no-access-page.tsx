import { AuthShell } from "./auth-shell";
import { LegalLink } from "./legal-link";
import styles from "./sign-in.module.css";
import { SignOutForm } from "./sign-out-form";
import type { SignInBrand } from "./types";

// Same text as SAFE_FAILURE_MESSAGE.not_a_member in src/platform/tenancy/resolve-tenant-context.ts
// (T-101). brand-modes.test.tsx asserts the two are equal, so a change to either fails the test.
export const NO_ACCESS_COPY = "You do not have access to this workspace.";

/** `csrfToken` is present when there is a session to end: someone signed in with the wrong account can leave (#551). */
export function NoAccessPage({ brand, host, csrfToken }: { brand: SignInBrand; host?: string; csrfToken?: string }) {
  return (
    <AuthShell brand={brand} host={host}>
      <h1 className={styles.heading}>No access</h1>
      <p className={styles.body}>{NO_ACCESS_COPY}</p>
      {csrfToken ? <SignOutForm csrfToken={csrfToken} className={styles.form} buttonClassName={styles.primary} /> : null}
      <LegalLink />
    </AuthShell>
  );
}
