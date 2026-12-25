# Signed-out access to workspace pages

Nobody without a session sees a workspace page's data.

## Sub-features

- `/`, chat, forms, evals, knowledge and the admin data pages lead to `/login`.
- So do set-password, one eval case and one form, whatever the id.
- The admin hub, the legal page and the invitation page open without a session.
- An unmatched path shows the not-found page.

## How to get to it (user POV)

Follow a bookmark or an emailed link to any workspace page while signed out.

## Driving it with verify.mjs

`launch`, then `run workspace-access`.

Proof: each gated path ends at `/login`; `/admin` shows its heading, one sentence and five links, nothing else; `/invitation` without a token says the link is not complete and sends nothing; `/no-such-page` answers 404.

## Gotchas

- `/admin` itself reads no session. It is a page of links (`src/app/(tenant)/admin/page.tsx`); the pages behind it are gated. If tenant data is ever added there, it needs the same gate, and the line count in this journey fails to say so.
- Under `next dev` pages take the host from `TERRAOI_DEV_HOST`, which `launch` sets, not from the address. The host rules for pages are proved by `src/proxy.loopback.test.ts`. Route handlers do use the address here.
- `/invitation` is where an invitation email lands, so it is not gated. The token is after the `#`; opening a real one needs the database.
- Add a new workspace page to `GATED` in the journey.
