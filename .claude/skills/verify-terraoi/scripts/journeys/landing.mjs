import { SITE_HOST } from "../shared.mjs";

export const host = SITE_HOST;

export default async function ({ page, check, shot, backendCalls }) {
  await page.goto("/");
  check("the TerraOI site answers", (await page.text()).includes("AI operations for air, surface, and subsurface."));
  await shot("landing");

  await page.fill("Go to your workspace", "https://company1.terraoi.app");
  await page.click("button", "Continue");
  await page.waitForText("Enter just the first part of your address, like company1.");
  check("a pasted address does not navigate", (await page.url()) === `https://${SITE_HOST}/`);
  await shot("pasted-address-hint");

  await page.goto("/privacy");
  check("the privacy notice opens", (await page.text()).includes("Privacy notice for pilot inquiries"));

  // Last, because it leaves the site. The other host does not resolve here; the attempt is the proof.
  await page.goto("/");
  const loaded = page.responses.length;
  await page.fill("Go to your workspace", "company1");
  await page.click("button", "Continue");
  await page.until("a navigation to the workspace", () => page.requested.includes("https://company1.terraoi.app/"));
  check("the finder goes straight to the workspace address", true);
  check("it never asked the server whether the workspace exists", (await backendCalls()).length === 0 && !page.responses.slice(loaded).some((r) => new URL(r.url).host === SITE_HOST));
}
