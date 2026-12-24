# Public site and workspace finder

`terraoi.app` presents the product and sends an employee to their company's address.

## Sub-features

- Landing page, with links to its sections.
- Workspace finder: a company name goes to `https://<name>.terraoi.app/`; a pasted address or a wrong format gets a hint.
- Privacy notice.

## How to get to it (user POV)

Open `terraoi.app`. The finder is under the headline. The privacy notice is linked from the inquiry form.

## Driving it with verify.mjs

`launch --host terraoi.app`, then `run landing`. Field `Go to your workspace`, button `Continue`.

Proof: a pasted address shows the hint and the page stays put; `company1` makes the browser request `https://company1.terraoi.app/`; the page asks neither the app nor the backend anything on the way, because the finder must not reveal which workspaces exist.

## Gotchas

- The workspace address does not resolve in this browser, so the last step ends on an error page. The request is the proof.
- On a tenant host, `/` goes to `/chat` and `/privacy` shows "Workspace not found".
