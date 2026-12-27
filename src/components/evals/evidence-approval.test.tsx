// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EvidencePicker } from "./evidence-picker";

const VERSION = "71000000-0000-4000-8000-000000000002";
const CHUNK = "81000000-0000-4000-8000-000000000004";
const CASE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEXT = "Before any flight, confirm the compass calibration is current.";

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const approve = () => click(/^(Approve with these quotes|Approving…)$/);

async function chooseOne(dataClass: string, caseClass: "internal" | "client_confidential" = "internal") {
  render(
    <EvidencePicker
      csrfToken="synthetic-token"
      item={{ id: CASE_ID, revision: 3, question: "Q?", answerPoints: ["A."], expectedSource: "S", dataClass: caseClass }}
    />,
  );
  const place = { page: 12, section: null, table: null, dataClass };
  answer({ hits: [{ sourceVersionId: VERSION, chunkId: CHUNK, excerpt: TEXT, byFileName: false, ...place }], more: false, narrowed: true });
  fireEvent.change(screen.getByLabelText("Words to look for"), { target: { value: "compass" } });
  click("Search");
  await screen.findByText("1 passage found.");
  answer({ fileName: "synthetic.pdf", versionNumber: 2, passages: [{ chunkId: CHUNK, chunkIndex: 4, text: TEXT, ...place }], nextIndex: null });
  click(/^Open/);
  await screen.findByRole("heading", { name: /synthetic\.pdf/ });
  click(/^Use the whole passage/);
  fetchMock.mockClear();
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("EvidencePicker, approving", () => {
  it("sends the ids and the exact quotes, then shows the outcome and takes focus to it", async () => {
    await chooseOne("internal");
    answer({ ok: true });
    approve();
    const done = await screen.findByRole("heading", { name: "Case approved" });
    await waitFor(() => expect(document.activeElement).toBe(done));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/evals/decide");
    expect(JSON.parse(String(init.body))).toEqual({
      csrfToken: "synthetic-token",
      caseId: CASE_ID,
      revision: 3,
      decision: "approve",
      evidence: [{ sourceVersionId: VERSION, chunkId: CHUNK, quotedText: TEXT }],
    });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("link", { name: "Open the case" }).getAttribute("href")).toBe(`/evals/${CASE_ID}`);
  });

  it("asks for a quote before it sends anything", async () => {
    await chooseOne("internal");
    click("Remove quote 1");
    approve();
    expect(screen.getByRole("alert").textContent).toMatch(/Choose at least one quote/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says before the approval that a higher class will raise the case's, and only then", async () => {
    await chooseOne("client_confidential");
    expect(screen.getByText(/raises the case from Internal to Client confidential/)).toBeTruthy();
    cleanup();
    await chooseOne("internal", "client_confidential");
    expect(screen.queryByText(/raises the case/)).toBeNull();
  });

  it("keeps the quotes and shows the server's reason when the approval is refused", async () => {
    await chooseOne("internal");
    answer({ ok: false, message: "Quote 1: does not match. Nothing was saved." }, 422);
    approve();
    expect((await screen.findByRole("alert")).textContent).toBe("Quote 1: does not match. Nothing was saved.");
    expect(screen.getByRole("heading", { name: "Chosen quotes (1 of 10)" })).toBeTruthy();
    answer({ ok: true });
    approve();
    await screen.findByRole("heading", { name: "Case approved" });
  });

  it("does not claim an outcome it does not know", async () => {
    await chooseOne("internal");
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    approve();
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed.*another tab/);
    answer({ unexpected: true });
    approve();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed/);
  });

  it("sends one approval for two clicks, and keeps the quotes as sent while it waits", async () => {
    await chooseOne("internal");
    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
    approve();
    approve();
    click("Remove quote 1");
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: /^Passage/ }).setSelectionRange(0, 6);
    click(/^Use the selected text/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "Chosen quotes (1 of 10)" })).toBeTruthy();
    finish(new Response(JSON.stringify({ ok: true })));
    await screen.findByRole("heading", { name: "Case approved" });
  });
});
