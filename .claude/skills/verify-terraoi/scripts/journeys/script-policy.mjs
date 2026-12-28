// #900: a page runs its own scripts and none that someone else put into it.
export const host = "company1.terraoi.app";

export default async function ({ page, check, shot }) {
  await page.goto("/login");
  check("the page's own scripts ran, and the policy blocked nothing", page.errors.length === 0);

  // As a parser meets them, which is how markup that slipped into a page arrives.
  await page.evaluate(`(() => {
    const frame = document.body.appendChild(document.createElement("iframe")); // inherits this page's policy
    window.hits = [];
    frame.contentDocument.write('<script>parent.hits.push("control: the frame can reach the page")<\\/script>');
    frame.contentDocument.write('<script nonce="guess">parent.hits.push("a guessed nonce")<\\/script>');
    frame.contentDocument.write('<script src="/_next/static/any.js" onerror="parent.hits.push(1)"><\\/script>');
    frame.contentDocument.write('<img src="/none" onerror="parent.hits.push(2)">');
    frame.contentDocument.close();
  })()`);
  const blocked = await page.until("the policy to block them", () => page.errors.length >= 4 && [...page.errors], 15);
  check(`no injected script ran (${blocked.length} blocked)`, (await page.evaluate("window.hits.length")) === 0);
  page.errors.length = 0;

  const nonces = [];
  for (let i = 0; i < 2; i++) {
    await page.goto("/login");
    nonces.push(await page.evaluate('document.querySelector("script[nonce]").nonce'));
  }
  check("each response has its own nonce", nonces[0].length >= 22 && nonces[0] !== nonces[1]);
  await shot("login-under-the-policy");
}
