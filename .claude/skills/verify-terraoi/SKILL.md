---
name: verify-terraoi
description: "Drive the real TerraOI web app in a browser and capture proof: the terraoi.app site, pilot inquiry, tenant sign-in, signed-out access and the chat page. Use to prove a change to src/app, src/components, sign-in, branding or host routing works, to reproduce a UI bug, or to take before/after evidence for a PR."
---

# Verify TerraOI

Runs this checkout with `next dev` behind its real public address (`https://company1.terraoi.app`) and drives it with headless Chrome. Every name except the app's own fails to resolve in that browser, and it ignores any proxy, so a journey never reaches the live site. That covers the app's traffic only: the dev server and Chrome may contact npm and Google for themselves. It needs `pnpm install`, Chrome or Edge (`CHROME=<path>` if it is not found), and no Docker, secrets or extra packages.

It adds to `pnpm verify`; it does not replace it. Run everything from the root of the checkout you changed.

```bash
V=.claude/skills/verify-terraoi/scripts/verify.mjs
```

## What is real

| Real | Stand-in (`scripts/server.mjs`) |
|---|---|
| Pages, route handlers, proxy, guards, CSRF, brand loader, cookies, host and Origin checks | Supabase REST and Auth: one tenant, Company1, with a synthetic brand. Every call is recorded |
| The browser, with real clicks and typing | Rate limiters: always allow |
| | Turnstile's browser script: always passes |

**Not reachable: anything after sign-in.** Sessions live in Postgres, and none is running. A real answer, forms, uploads, review and admin writes need the staging check in [COORDINATION.md §6a](../../../docs/COORDINATION.md). Say so in your evidence; do not imply they were covered. RLS and SQL are proved by `pnpm db:test`, never here.

## Launch

Start it as a background task and wait for the `READY` line (about 10 to 30 seconds; the first page has rendered by then):

```bash
node $V launch                              # company1.terraoi.app, brand mode "powered"
node $V launch --brand customer             # or terraoi: the platform brand, as when a tenant has none
node $V launch --host terraoi.app           # the public site
node $V launch --host company9.terraoi.app  # an unregistered tenant address
```

One instance serves one host. One checkout runs one instance, and Next refuses a second `next dev` in the same folder, so a `pnpm dev` there must be stopped by whoever started it. Another worktree is independent: all ports are picked by the system.

## Doctor

```bash
node $V doctor
```

Read-only. Checks that the process is the one this checkout launched, its host and brand, `/api/health`, and that the commit has not moved since launch. Run it first when anything looks off. `run` runs it too.

## Drive

```bash
node $V run sign-in        # a journey from scripts/journeys/
node $V run /path/to/my-change.mjs
```

| Journey | Launch with |
|---|---|
| `sign-in`, `workspace-access`, `chat` | the default host |
| `landing`, `pilot-inquiry` | `--host terraoi.app` |

Run one journey at a time per instance: they share the record of backend calls. [features/](features/README.md) says what each feature is and what proves it. Read the feature's file before you drive it.

For your own change, write a journey in your scratch folder, or extend the mapped one if the behaviour is lasting:

```js
export const host = "company1.terraoi.app";
export const viewport = { width: 375, height: 812 }; // optional; default 1280 x 900
export default async function ({ page, check, shot, backendCalls }) {
  await page.goto("/login");
  await page.fill("Work email", "worker@example.test");      // by label
  await page.click("button", "Email me a sign-in link");     // by role and exact accessible name
  await page.waitForText("Check your email");
  check("one link was requested", (await backendCalls()).filter((c) => c.path === "/auth/v1/otp").length === 1);
  await shot("sent");
}
```

`page` also has `text()`, `url()`, `find(role, name)`, `until(what, fn)`, `evaluate(js)`, `press("Tab" | "Enter")`, `type(value)`, `responses` (URL and status of each document and fetch) and `requested`. A `<summary>` has the role `DisclosureTriangle`. Never select by coordinates or CSS-module class. The next `goto` normally loads your latest edit to `src/`; an open page does not update itself. **Relaunch before you quote a result as proof:** the server can go on running the old code for a while after an edit. Also relaunch after editing `next.config.ts` or `scripts/server.mjs`.

## Evidence

Each run writes `.claude/verify/evidence/<time>-<journey>/`: `transcript.txt` (commit, uncommitted files, every check, the result), numbered screenshots, `responses.json` and `backend-calls.json`. It is ignored by git. Quote the transcript in the PR; captures worth keeping go to `docs/evidence/T-NNN/` as [REPO-STRUCTURE.md](../../../docs/REPO-STRUCTURE.md) says.

A proof:

- goes through the page as a user does, not through an internal function or a direct `fetch`;
- shows the action and the state after it, and checks the side effect (the call sent, the status returned) as well as the text;
- includes you **opening the screenshots**. A broken logo passes every text check;
- fails without your change. Run the journey on the old code too when you fix a bug.

An uncaught error in the page, or a page that reloads itself, fails the run. Never weaken a check to get a pass: fix the cause, or write the reason in the feature's Gotchas.

## Cleanup

```bash
node $V stop
```

Ends the instance this checkout launched and keeps the evidence. Each `run` closes its own browser and deletes its profile. So does a run stopped with Ctrl-C or SIGTERM. A run killed outright (on Windows, any kill) can leave both: end the `chrome` whose command line has that `verify-terraoi-` profile, then delete the folder from the temp directory. If `stop` says the process does not answer, end the background task you started. Never kill `node` or `chrome` by name: other sessions use both.
