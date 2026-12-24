import { TENANT_HOST } from "../shared.mjs";

export const host = TENANT_HOST;

const GATED = ["/chat", "/forms", "/evals", "/knowledge/upload", "/knowledge/review", "/knowledge/submissions", "/admin/members", "/admin/projects", "/admin/collections"];

export default async function ({ page, check, shot }) {
  // A tenant's `/` goes to /chat, which sends a visitor without a session to sign in.
  for (const path of ["/", ...GATED]) {
    await page.goto(path);
    check(`${path} sends a signed-out visitor to /login`, new URL(await page.url()).pathname === "/login");
  }
  await page.find("button", "Email me a sign-in link");
  await shot("signed-out-lands-on-login");

  // The admin hub is a page of links with no session read of its own; it must stay free of tenant data.
  await page.goto("/admin");
  check("/admin shows only its links", (await page.evaluate("document.querySelector('main section').innerText.split('\\n').filter(Boolean).length")) === 7);

  await page.goto("/no-such-page");
  check("an unmatched path answers 404", page.responses.some((r) => r.url.endsWith("/no-such-page") && r.status === 404));
  await shot("not-found");
}
