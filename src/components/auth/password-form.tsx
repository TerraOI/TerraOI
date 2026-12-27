import { isUsableAction } from "./form-action";
import type { FormAction } from "./magic-link-form";
import { PasswordResetForm } from "./password-reset-form";
import styles from "./sign-in.module.css";

/** Collapsed behind a native <details>, so it opens without client JS. */
/** `defaultOpen` keeps the form expanded after a failed attempt, so the user can retry. */
/** A string action posts to a route handler with a hidden `csrf_token`, as `MagicLinkForm` does. */
export function PasswordForm({
  action,
  resetAction,
  csrfToken,
  defaultOpen = false,
}: {
  action: FormAction | string;
  /** Adds "Forgot password?" below the form (#590). */
  resetAction?: FormAction | string;
  csrfToken?: string;
  defaultOpen?: boolean;
}) {
  // A refused string action (off-site path or no CSRF token) renders no form: fail closed (#44).
  if (!isUsableAction(action, csrfToken)) return null;
  const postsToUrl = typeof action === "string";
  return (
    <details className={styles.passwordToggle} open={defaultOpen}>
      <summary className={styles.secondary}>Use a password instead</summary>
      <form className={styles.form} action={action} method={postsToUrl ? "post" : undefined}>
        {csrfToken ? <input type="hidden" name="csrf_token" value={csrfToken} /> : null}
        <label className={styles.field}>
          <span className={styles.label}>Email</span>
          <input
            className={styles.input}
            name="email"
            type="email"
            autoComplete="username"
            inputMode="email"
            required
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Password</span>
          <input
            className={styles.input}
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
        </label>
        <button className={styles.primary} type="submit">
          Sign in
        </button>
      </form>
      <PasswordResetForm action={resetAction} csrfToken={csrfToken} />
    </details>
  );
}
