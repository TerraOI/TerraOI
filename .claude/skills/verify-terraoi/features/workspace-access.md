# Signed-out access to workspace pages

Nobody without a session sees a workspace page's data.

## Sub-features

- `/`, chat, forms, evals, knowledge and the admin data pages lead to `/login`.
- The admin hub and the legal page open without a session.
- An unmatched path shows the not-found page.

## How to get to it (user POV)

Follow a bookmark or an emailed link to any workspace page while signed out.

## Driving it with verify.mjs

`launch`, then `run workspace-access`.

Proof: each gated path ends at `/login`; `/admin` shows its heading, one sentence and five links, nothing else; `/no-such-page` answers 404.

## Gotchas

- `/admin` itself reads no session. It is a page of links (`src/app/(tenant)/admin/page.tsx`); the pages behind it are gated. If tenant data is ever added there, it needs the same gate, and the line count in this journey fails to say so.
- Under `next dev` pages take the host from `TERRAOI_DEV_HOST`, which `launch` sets, not from the address. The host rules for pages are proved by `src/proxy.loopback.test.ts`. Route handlers do use the address here.
- Add a new workspace page to `GATED` in the journey.
