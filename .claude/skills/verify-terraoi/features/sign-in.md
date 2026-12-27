# Tenant sign-in and branding

An employee signs in at their company's address, in the company's brand.

## Sub-features

- Magic link, and password behind "Use a password instead".
- "Forgot password?" under the password form, which asks only for the email address (#590).
- Brand modes: `powered` (tenant brand plus "Powered by TerraOI"), `customer` (tenant brand only), and the TerraOI brand when a tenant has none.
- "Workspace not found" at an unregistered address.
- Microsoft: only offered when the tenant allows an issuer. The stand-in says no, so there is no button.

## How to get to it (user POV)

Open `company1.terraoi.app`. Without a session, every workspace page leads to `/login`.

## Driving it with verify.mjs

`launch`, then `run sign-in`. Fields `Work email`, `Email`, `Password`; buttons `Email me a sign-in link`, `Sign in`; `DisclosureTriangle` `Use a password instead`. The reset part of the journey uses the keyboard only (`page.press`, `page.type`).

Proof: `POST /auth/magic-link` answers 303 and the page says "Check your email"; exactly one `/auth/v1/otp` call goes out, for the canonical address, with a PKCE challenge and this workspace's callback; a wrong password lands on `?outcome=invalid_credentials` with "Email or password is incorrect."; a reset request makes exactly one `/auth/v1/recover` call and shows the same "Check your email" page.

For branding, relaunch with each `--brand`, run it and compare the `login` screenshots. For an unregistered address, `launch --host company9.terraoi.app` and open `/login` from your own journey.

## Gotchas

- **Completing a sign-in is not covered**: the callback writes a session row, and there is no database. The stand-in refuses every password.
- `run sign-in` expects Company1's name and logo, so it fails with `--brand terraoi`. That is correct: use your own journey there.
- The POST routes require the exact Origin `https://<host>` with no port. On `localhost` they refuse every request, so `pnpm dev` cannot exercise sign-in.
- "Check your email" appears for any address, by design. The backend call is the proof, not the text.
