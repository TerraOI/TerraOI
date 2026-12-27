# Sign-in components (T-131)

Presentational sign-in screens for tenant portals. They contain **no auth logic**: no sessions, cookies, callbacks or provider calls. Lane 1 connects them to the real flows in `src/app/(tenant)/login/` under T-102 (magic link), T-201 (password and Microsoft) and T-204 (brand everywhere).

Preview all three brand modes with `pnpm dev` at `/dev/sign-in`. The route returns 404 in every other environment.

## Components

| Component | Props | Use |
|---|---|---|
| `SignInPage` | `SignInPageProps` (see `types.ts`) | The sign-in screen |
| `CheckEmailPage` | `{ brand }` | After a magic-link or password-reset request |
| `NoAccessPage` | `{ brand, host?, csrfToken? }` | Signed in, but not a member of this workspace. With `csrfToken` it shows `SignOutForm`, so someone signed in with the wrong account can leave ([#551](https://github.com/TerraOI/TerraOI/issues/551)). Its `NO_ACCESS_COPY` is tested equal to T-101's `SAFE_FAILURE_MESSAGE.not_a_member` |
| `UnknownAddressPage` | none | A host that maps to no tenant. It takes no tenant brand and always shows TerraOI branding (supervisor ruling, PR #20) |
| `MagicLinkForm`, `PasswordForm`, `PasswordResetForm`, `MicrosoftButton`, `StatusMessage`, `PoweredBy`, `SignOutForm` | | Building blocks used by the pages |

`SignInBrand` is a component-level shape, not a `src/contracts/` type. T-103 and T-204 map the validated `TenantBrand` onto it.

## Wiring (T-102, T-201)

```tsx
// src/app/(tenant)/login/page.tsx (sketch)
import { SignInPage } from "@/components/auth/sign-in-page";
import { requestMagicLink, signInWithPassword } from "./actions"; // "use server"

export default async function Login() {
  const brand = await loadSignInBrand(); // T-103/T-204
  return (
    <SignInPage
      brand={brand}
      enabledMethods={brand.methods}      // the tenant's configured order
      status={statusFromSearchParams()}  // narrow to SignInStatus; unknown values render no message
      magicLinkAction={requestMagicLink}
      passwordAction={signInWithPassword}
      passwordResetAction="/auth/password-reset"
      microsoftAction={view.microsoft ? "/auth/entra" : undefined} // the gate's answer for this host
      csrfToken={view.csrfToken}
    />
  );
}
```

- A method renders only when it is in `enabledMethods` **and** its action is passed. Leave one out to hide that method; there are no disabled buttons.
- The "or" divider appears only when Microsoft and at least one email method are both shown.
- Forms post `FormData` with `email` (and `password` for the password form).
- `passwordResetAction` adds "Forgot password?" under the password form, with a form that asks only for `email` ([#590](https://github.com/TerraOI/TerraOI/issues/590)). It never shows without the password form.
- Microsoft is a form too, not a link: `/auth/entra` accepts only a POST with the CSRF token. The login page passes `microsoftAction` only when the routed host's tenant has an allowed Entra issuer ([#557](https://github.com/TerraOI/TerraOI/issues/557), [ADR-0003 §3b](../../../docs/decisions/0003-session-and-identity-carrier.md)).
- `magicLinkAction`, `passwordAction`, `passwordResetAction` and `microsoftAction` also accept a string: the form then posts (`method="post"`) to that route handler with a hidden `csrf_token` from `csrfToken`. A string must be a same-origin path (`isSameOriginPath` in `form-action.ts`: one leading `/`, then not `/` or `\`, and no whitespace or control characters). An off-site, `javascript:` or relative string, or a string without `csrfToken`, renders no form, and the method counts as hidden ([#44](https://github.com/TerraOI/TerraOI/issues/44)).
- `link_invalid` shows the generic "link is not valid or has expired" copy and keeps the forms, so the user can request a new link.

## Rules these components enforce

- **No account probing.** Status text comes only from `STATUS_COPY` in `copy.ts`. No prop accepts free error text. `link_sent` reads the same whatever the address.
- **Customer mode.** No provider identity in product content, but the real host is always shown ([#65](https://github.com/TerraOI/TerraOI/issues/65), [ADR-0004 §7](../../../docs/decisions/0004-tenant-brand-contract.md)). Pass `host` to `SignInPage`, `NoAccessPage` and `CheckEmailPage`; `AuthShell` renders it inside a `data-brand-fact="routing"` island. `brand-modes.test.tsx` removes the marked islands, asserts no `/terraoi/i` in what is left, and asserts the routing island shows the host, so hiding the host fails the test. `host` is a prop beside `SignInBrand`, not a field of it (ADR-0004 §3).
- **Brand colors** must be `#RRGGBB`; any other value is replaced by a neutral color. They apply only as `--primary`, `--on-primary` and `--accent` on the page root. There's no inline `background-color` and no `dangerouslySetInnerHTML`.
- **Accessibility.** Every input sits inside its `<label>`. Email fields use `autocomplete="username"`, and the password field uses `current-password`. Status text is in a `role="status"` `aria-live="polite"` region that is always mounted. Targets are at least 44 px, and focus rings are visible.

## Left to T-204

The page `<title>` and favicon come from T-204's `generateMetadata`. These components never set them, so customer mode stays free of TerraOI there as well. T-204 also owns email templates and error boundaries.

## Known follow-ups

- Fixture logos are inline `data:` SVGs, because there is no `public/` yet (T-103 owns it).
