import { TENANT_HOST } from "../shared.mjs";

export const host = TENANT_HOST;

export default async function ({ page, state, check, shot }) {
  await page.goto(`/dev/chat?mode=${state.brand}`);
  const shown = await page.evaluate("document.body.textContent"); // the status line is upper-cased by CSS
  check("the stored question and its evidence are shown", shown.includes("Was grid four surveyed twice?") && shown.includes("Evidence"));
  check("the answer says what it rests on", shown.includes("Answered from your documents"));
  await shot("resumed-conversation");

  // The send is real: the visitor has no session, so the server refuses and the words must survive.
  const question = "Which grid was surveyed last?";
  await page.fill("Question", question);
  await shot("question-typed");
  await page.click("button", "Ask");
  await page.waitForText("Please sign in to continue.");
  check("POST /api/chat answered 401", page.responses.some((r) => r.url.endsWith("/api/chat") && r.status === 401));
  check("the question is handed back to the box", (await page.evaluate("document.querySelector('textarea').value")) === question);
  check("no pending turn is left behind", !(await page.text()).includes(question));
  await shot("refused-question-kept");

  await page.fill("Question", "x".repeat(20_000));
  await page.waitForText("20,000 of ");
  check("a question over the limit cannot be sent", (await page.find("button", "Ask")).properties.disabled === true);
  await shot("question-too-long");

  await page.click("button", "Useful");
  await page.waitForText("Your feedback could not be saved. Please try again.");
  check("a rating that was not stored is not shown as chosen", (await page.find("button", "Useful")).properties.pressed !== "true");
  await shot("rating-refused");
}
