import { isUsableAction } from "./form-action";
import styles from "./sign-in.module.css";
import type { SignInFormAction } from "./types";

/** Microsoft's four-square logo, per its sign-in branding guidelines. */
function MicrosoftLogo() {
  return (
    <svg className={styles.msLogo} width="20" height="20" viewBox="0 0 21 21" aria-hidden="true" focusable="false">
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

/** A form, not a link: `/auth/entra` accepts only a POST with this host's CSRF token (#557). */
export function MicrosoftButton({ action, csrfToken }: { action: SignInFormAction | string; csrfToken?: string }) {
  // A refused string action (off-site path or no CSRF token) renders no form: fail closed (#44).
  if (!isUsableAction(action, csrfToken)) return null;
  return (
    <form className={styles.form} action={action} method={typeof action === "string" ? "post" : undefined}>
      {csrfToken ? <input type="hidden" name="csrf_token" value={csrfToken} /> : null}
      <button className={styles.microsoft} type="submit">
        <MicrosoftLogo />
        <span>Sign in with Microsoft</span>
      </button>
    </form>
  );
}
