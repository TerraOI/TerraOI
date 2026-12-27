import { TENANT_HOST } from "../shared.mjs";

export const host = TENANT_HOST;

export default async function ({ page, check, shot, backendCalls }) {
  await page.goto("/login");
  check("the page names the tenant, not a login for TerraOI", (await page.text()).includes("Sign in to Company1"));
  check("it shows the workspace address", (await page.text()).includes(TENANT_HOST));
  await page.until("the tenant logo", () => page.evaluate("document.querySelector('img[alt=Company1]')?.naturalWidth > 0"));
  await shot("login");

  await page.fill("Work email", "Worker@Example.test");
  await shot("email-typed");
  await page.click("button", "Email me a sign-in link");
  await page.waitForText("Check your email");
  check("the answer does not say whether the account exists", (await page.text()).includes("If this address can sign in, we've sent a link."));
  check("POST /auth/magic-link answered 303", page.responses.some((r) => r.url.endsWith("/auth/magic-link") && r.status === 303));
  const otp = (await backendCalls()).filter((c) => c.path === "/auth/v1/otp");
  check("exactly one link was requested, for the canonical address", otp.length === 1 && otp[0].body.email === "worker@example.test");
  check("the link returns to this workspace's callback", otp[0].query.redirect_to?.startsWith(`https://${TENANT_HOST}/auth/callback?state=`));
  check("the request carries a PKCE challenge", otp[0].body.code_challenge_method === "s256" && otp[0].body.code_challenge?.length > 40);
  await shot("check-your-email");

  await page.goto("/login");
  await page.evaluate("document.querySelector('details > summary').scrollIntoView()");
  await page.click("DisclosureTriangle", "Use a password instead");
  await page.fill("Email", "worker@example.test");
  await page.fill("Password", "wrong-synthetic-password");
  await page.click("button", "Sign in");
  await page.waitForText("Email or password is incorrect.");
  check("the refusal is on /login", (await page.url()).startsWith(`https://${TENANT_HOST}/login?outcome=invalid_credentials`));
  await shot("password-refused");

  // #590, by keyboard only.
  await page.goto("/login");
  const tabTo = async (what, matches) => {
    for (let presses = 0; presses < 20; presses++) {
      await page.press("Tab");
      if (await page.evaluate(`(() => { const e = document.activeElement; return ${matches}; })()`)) return;
    }
    throw new Error(`Tab never reached ${what}`);
  };
  await tabTo("the password section", `e.textContent === "Use a password instead"`);
  await page.press("Enter");
  await tabTo("Forgot password?", `e.textContent === "Forgot password?"`);
  await page.press("Enter");
  await shot("reset-form");
  await tabTo("the reset address", `e.labels?.[0]?.textContent === "Email address"`);
  await page.type("Worker@Example.test");
  await page.press("Enter");
  await page.waitForText("Check your email");
  check("POST /auth/password-reset answered 303", page.responses.some((r) => r.url.endsWith("/auth/password-reset") && r.status === 303));
  const recover = (await backendCalls()).filter((c) => c.path === "/auth/v1/recover");
  check("exactly one reset was requested, for the canonical address", recover.length === 1 && recover[0].body.email === "worker@example.test");
  check("no address is in a URL", ![...page.requested, ...page.responses.map((r) => r.url), await page.url()].some((u) => /worker(@|%40)/i.test(JSON.stringify(u))));
  await shot("reset-check-your-email");
}
