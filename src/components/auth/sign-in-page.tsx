import { AuthShell } from "./auth-shell";
import { isUsableAction } from "./form-action";
import { LegalLink } from "./legal-link";
import { MagicLinkForm } from "./magic-link-form";
import { MicrosoftButton } from "./method-buttons";
import { PasswordForm } from "./password-form";
import styles from "./sign-in.module.css";
import { StatusMessage } from "./status-message";
import type { SignInPageProps } from "./types";

export function SignInPage({
  brand,
  host,
  enabledMethods,
  status,
  magicLinkAction,
  csrfToken,
  passwordAction,
  passwordResetAction,
  microsoftAction,
}: SignInPageProps) {
  // A method renders only when it is enabled AND its wiring was passed in: no disabled buttons.
  // A string action also needs a same-origin path and a CSRF token, or its form is refused (#44).
  const showMicrosoft = enabledMethods.includes("microsoft") && isUsableAction(microsoftAction, csrfToken);
  const showMagicLink = enabledMethods.includes("magic_link") && isUsableAction(magicLinkAction, csrfToken);
  const showPassword = enabledMethods.includes("password") && isUsableAction(passwordAction, csrfToken);
  const showDivider = showMicrosoft && (showMagicLink || showPassword);

  return (
    <AuthShell brand={brand} host={host}>
      <h1 className={styles.heading}>Sign in to {brand.name}</h1>

      {showMicrosoft && microsoftAction && <MicrosoftButton action={microsoftAction} csrfToken={csrfToken} />}

      {showDivider && (
        <div className={styles.divider}>
          <span>or</span>
        </div>
      )}

      {showMagicLink && magicLinkAction && (
        <MagicLinkForm action={magicLinkAction} csrfToken={csrfToken} />
      )}

      {showPassword && passwordAction && (
        <PasswordForm
          action={passwordAction}
          resetAction={passwordResetAction}
          csrfToken={csrfToken}
          defaultOpen={status === "invalid_credentials"}
        />
      )}

      <StatusMessage status={status} />

      <LegalLink />
    </AuthShell>
  );
}
