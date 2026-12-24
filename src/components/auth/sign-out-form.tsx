/** The one sign-out form: the workspace shell and the no-access page both render it (#551). */
export function SignOutForm({
  csrfToken,
  className,
  buttonClassName,
}: {
  csrfToken: string;
  className?: string;
  buttonClassName?: string;
}) {
  return (
    <form className={className} action="/auth/sign-out" method="post">
      <input type="hidden" name="csrf_token" value={csrfToken} />
      <button className={buttonClassName} type="submit">
        Sign out
      </button>
    </form>
  );
}
