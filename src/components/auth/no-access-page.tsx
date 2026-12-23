import { AuthShell } from "./auth-shell";
import { LegalLink } from "./legal-link";
import styles from "./sign-in.module.css";
import type { SignInBrand } from "./types";

// Same text as SAFE_FAILURE_MESSAGE.not_a_member in src/platform/tenancy/resolve-tenant-context.ts
// (T-101). brand-modes.test.tsx asserts the two are equal, so a change to either fails the test.
export const NO_ACCESS_COPY = "You do not have access to this workspace.";

export function NoAccessPage({ brand, host }: { brand: SignInBrand; host?: string }) {
  return (
    <AuthShell brand={brand} host={host}>
      <h1 className={styles.heading}>No access</h1>
      <p className={styles.body}>{NO_ACCESS_COPY}</p>
      <LegalLink />
    </AuthShell>
  );
}
