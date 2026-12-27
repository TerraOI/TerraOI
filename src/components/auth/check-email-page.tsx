import { AuthShell } from "./auth-shell";
import { STATUS_COPY } from "./copy";
import { LegalLink } from "./legal-link";
import styles from "./sign-in.module.css";
import type { SignInBrand } from "./types";

/** Shown after a magic-link or password-reset request. Identical whether or not the address has an account. */
export function CheckEmailPage({ brand, host }: { brand: SignInBrand; host?: string }) {
  return (
    <AuthShell brand={brand} host={host}>
      <h1 className={styles.heading}>Check your email</h1>
      <p className={styles.body}>{STATUS_COPY.link_sent}</p>
      <LegalLink />
    </AuthShell>
  );
}
