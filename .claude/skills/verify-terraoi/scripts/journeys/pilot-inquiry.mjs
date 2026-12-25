import { SITE_HOST } from "../shared.mjs";

export const host = SITE_HOST;

const answered = (page, status) => page.until(`/api/pilot-inquiry to answer ${status}`, () => page.responses.some((r) => r.url.endsWith("/api/pilot-inquiry") && r.status === status));

export default async function ({ page, check, shot }) {
  await page.goto("/");
  await page.waitForText("[verification stand-in]");
  await page.click("button", "Send inquiry");
  await answered(page, 400);
  await page.waitForText("Check the highlighted fields.");
  const text = await page.text();
  for (const message of ["Enter your name (up to 120 characters).", "Enter a valid work email.", "Enter your company (up to 160 characters).", "Choose at least one service.", "Confirm you have read the privacy notice."]) {
    check(`the server's message is shown: ${message}`, text.includes(message));
  }
  check("focus is on the first invalid field", (await page.evaluate("document.activeElement.name")) === "name");
  await shot("field-errors");

  await page.fill("Name", "Synthetic Person");
  await page.fill("Work email", "person@example.test");
  await page.fill("Company", "Example Surveys");
  await page.click("checkbox", "GPR");
  await page.click("checkbox", "I have read the privacy notice.");
  await shot("form-filled");
  await page.click("button", "Send inquiry");
  // No Turnstile secret is bound here, so the server must refuse a valid form (it fails closed).
  await page.waitForText("Verification failed. Try again.");
  check("an unverified inquiry is not reported as received", !(await page.text()).includes("Thanks. We'll reply by email."));
  check("what was typed is kept", (await page.evaluate("document.querySelector('[name=company]').value")) === "Example Surveys");
  await shot("verification-refused");
}
