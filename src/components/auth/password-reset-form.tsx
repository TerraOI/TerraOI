import { isUsableAction } from "./form-action";
import styles from "./sign-in.module.css";
import type { SignInFormAction } from "./types";

/** "Forgot password?": asks only for the email address (#590). A native <details>, so it opens without client JS. */
export function PasswordResetForm({ action, csrfToken }: { action?: SignInFormAction | string; csrfToken?: string }) {
  // A refused string action (off-site path or no CSRF token) renders no form: fail closed (#44).
  if (!isUsableAction(action, csrfToken)) return null;
  return (
    <details>
      <summary className={styles.forgot}>Forgot password?</summary>
      <form className={styles.form} action={action} method={typeof action === "string" ? "post" : undefined}>
        {csrfToken ? <input type="hidden" name="csrf_token" value={csrfToken} /> : null}
        <label className={styles.field}>
          <span className={styles.label}>Email address</span>
          <input
            className={styles.input}
            name="email"
            type="email"
            autoComplete="username"
            inputMode="email"
            required
          />
        </label>
        <button className={styles.primary} type="submit">
          Email me a reset link
        </button>
      </form>
    </details>
  );
}
