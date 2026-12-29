// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EvidenceQuotes } from "@/platform/evals/approve-with-evidence";

import { MAX_QUOTE_CHARS, MAX_QUOTES } from "./evidence-limits";
import { EvidencePicker, rawSlice } from "./evidence-picker";

const VERSION = "71000000-0000-4000-8000-000000000002";
const id = (n: number) => `81000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TEXT = "Before any flight, confirm the compass calibration is current.";

const hit = (n: number, overrides: Record<string, unknown> = {}) => ({
  sourceVersionId: VERSION,
  chunkId: id(n),
  page: 12,
  section: "3.2.1",
  table: null,
  excerpt: `Excerpt ${n}.`,
  dataClass: "internal",
  byFileName: false,
  ...overrides,
});
const found = (overrides: Record<string, unknown> = {}) => ({ hits: [hit(4)], more: false, narrowed: true, ...overrides });
const passage = (n: number, overrides: Record<string, unknown> = {}) => ({
  chunkId: id(n),
  chunkIndex: n,
  page: 12,
  section: "3.2.1",
  table: null,
  text: TEXT,
  dataClass: "internal",
  ...overrides,
});
const doc = (overrides: Record<string, unknown> = {}) => ({
  fileName: "synthetic-manual.pdf",
  versionNumber: 2,
  passages: [passage(4), passage(5, { section: null, page: 13 })],
  nextIndex: 6,
  ...overrides,
});

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const sent = (n: number) => JSON.parse(String((fetchMock.mock.calls[n] as [string, RequestInit])[1].body)) as unknown;
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

const CASE = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  revision: 3,
  question: "What must be checked before a flight?",
  answerPoints: ["The compass calibration."],
  expectedSource: "SYNTH-UAV-MAN-A17 page:12",
  dataClass: "internal" as const,
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  render(<EvidencePicker item={CASE} csrfToken="synthetic-token" />);
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

async function search(words = "compass calibration") {
  fireEvent.change(screen.getByLabelText("Words to look for"), { target: { value: words } });
  click("Search");
  await waitFor(() => expect(screen.queryByText("Searching…")).toBeNull());
}
async function openFirst() {
  answer(found());
  await search();
  answer(doc());
  click(/^Open/);
  return screen.findByRole("heading", { name: /synthetic-manual\.pdf/ });
}
function select(n: number, start: number, end: number) {
  const box = screen.getAllByRole<HTMLTextAreaElement>("textbox", { name: /^Passage/ })[n];
  if (box === undefined) throw new Error("no such passage");
  box.setSelectionRange(start, end);
}
const chosen = () => within(screen.getByRole("region", { name: /^Chosen quotes/ }));

describe("EvidencePicker, finding a passage", () => {
  it("shows what the case needs beside the search", () => {
    expect(screen.getByText(CASE.question)).toBeTruthy();
    expect(screen.getByText("The compass calibration.")).toBeTruthy();
    expect(screen.getByText(CASE.expectedSource)).toBeTruthy();
  });

  it("posts the words, never puts them in the address, and lists where each passage is", async () => {
    answer(found());
    await search("  compass calibration ");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/evals/${CASE.id}/evidence/passages`);
    expect(sent(0)).toEqual({ action: "search", words: "compass calibration" });
    expect(screen.getByRole("status").textContent).toContain("1 passage found");
    expect(screen.getByText("Excerpt 4.").closest("li")?.textContent).toContain("Page 12 · 3.2.1");
  });

  it("says that nothing was found, that there may be more, and that every service was searched", async () => {
    answer(found({ hits: [] }));
    await search();
    expect(screen.getByRole("status").textContent).toContain("No passage found");
    answer(found({ more: true, narrowed: false }));
    await search();
    expect(screen.getByRole("status").textContent).toMatch(/There may be more/);
    expect(screen.getByText(/every document you can read/)).toBeTruthy();
  });

  it("says when only the file name matched", async () => {
    answer(found({ hits: [hit(0, { byFileName: true })] }));
    await search();
    expect(screen.getByText(/The file name matches/)).toBeTruthy();
  });

  it("asks for words before it sends anything", async () => {
    click("Search");
    expect(screen.getByRole("alert").textContent).toContain("Type");
    expect(document.activeElement).toBe(screen.getByLabelText("Words to look for"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the server's reason, and one of its own for an answer it does not know", async () => {
    answer({ ok: false, error: "unavailable", message: "The documents could not be read." }, 503);
    await search();
    expect(screen.getByRole("alert").textContent).toBe("The documents could not be read.");
    answer({ hits: "?" });
    await search();
    expect(screen.getByRole("alert").textContent).toMatch(/could not be read/);
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await search();
    expect(screen.getByRole("alert").textContent).toMatch(/could not be read/);
  });

  it("shows document text as text", async () => {
    answer(found({ hits: [hit(4, { excerpt: "<b>bold</b>" })] }));
    await search();
    expect(screen.getByText("<b>bold</b>")).toBeTruthy();
  });
});

describe("EvidencePicker, reading a document", () => {
  it("opens at the passage and moves focus to the document", async () => {
    const heading = await openFirst();
    expect(sent(1)).toEqual({ action: "open", sourceVersionId: VERSION, start: { chunkId: id(4) } });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(heading.textContent).toContain("version 2");
    expect(screen.getAllByRole<HTMLTextAreaElement>("textbox", { name: /^Passage/ }).map((box) => [box.value, box.getAttribute("aria-readonly")])).toEqual([
      [TEXT, "true"],
      [TEXT, "true"],
    ]);
  });

  it("goes on, back, to the start and to a page", async () => {
    await openFirst();
    answer(doc({ passages: [passage(6)], nextIndex: null }));
    click("Next passages");
    await waitFor(() => expect(sent(2)).toEqual({ action: "open", sourceVersionId: VERSION, start: { fromIndex: 6 } }));
    await waitFor(() => expect(screen.queryByText("Reading…")).toBeNull());
    expect(screen.getByRole("button", { name: "Next passages" }).getAttribute("aria-disabled")).toBe("true");
    click("Next passages");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    answer(doc());
    click("Previous passages");
    await waitFor(() => expect(sent(3)).toEqual({ action: "open", sourceVersionId: VERSION, start: { chunkId: id(4) } }));
    await waitFor(() => expect(screen.queryByText("Reading…")).toBeNull());
    expect(screen.getByRole("button", { name: "Previous passages" }).getAttribute("aria-disabled")).toBe("true");

    answer(doc());
    click("Start of the document");
    await waitFor(() => expect(sent(4)).toMatchObject({ start: { fromIndex: 0 } }));
    await waitFor(() => expect(screen.queryByText("Reading…")).toBeNull());

    answer(doc());
    fireEvent.change(screen.getByLabelText("Page number"), { target: { value: "31" } });
    click("Go to page");
    await waitFor(() => expect(sent(5)).toMatchObject({ start: { page: 31 } }));
  });

  it("keeps the page it shows when the next one cannot be read", async () => {
    await openFirst();
    answer({ ok: false, error: "passage_unavailable", message: "There is nothing to show here." }, 404);
    fireEvent.change(screen.getByLabelText("Page number"), { target: { value: "900" } });
    click("Go to page");
    expect((await screen.findByRole("alert")).textContent).toBe("There is nothing to show here.");
    expect(screen.getAllByRole("textbox", { name: /^Passage/ })).toHaveLength(2);
  });

  it("refuses a page that is no page number", async () => {
    await openFirst();
    fireEvent.change(screen.getByLabelText("Page number"), { target: { value: "0" } });
    click("Go to page");
    expect(screen.getByRole("alert").textContent).toMatch(/page number/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("EvidencePicker, choosing a quote", () => {
  it("lets the keyboard select in a passage, and changes no text", async () => {
    await openFirst();
    const box = screen.getAllByRole<HTMLTextAreaElement>("textbox", { name: /^Passage/ })[0] as HTMLTextAreaElement;
    // Chrome gives the keyboard no selection in a box marked readonly.
    expect(box.readOnly).toBe(false);
    for (const inputType of ["insertText", "deleteContentBackward", "insertFromPaste", "deleteByCut"]) {
      const edit = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true });
      box.dispatchEvent(edit);
      expect(edit.defaultPrevented).toBe(true);
    }
    fireEvent.change(box, { target: { value: "typed over" } });
    expect(box.value).toBe(TEXT);
  });

  it("refuses an edit from the moment a passage is in the page", async () => {
    const refused: boolean[] = [];
    const watcher = new MutationObserver(() => {
      const box = document.querySelector("textarea");
      if (box === null || refused.length > 0) return;
      const edit = new InputEvent("beforeinput", { inputType: "insertText", bubbles: true, cancelable: true });
      box.dispatchEvent(edit);
      refused.push(edit.defaultPrevented);
    });
    watcher.observe(document.body, { childList: true, subtree: true });
    await openFirst();
    watcher.disconnect();
    expect(refused).toEqual([true]);
  });

  it("takes the selected text exactly, with its place, and can remove it", async () => {
    await openFirst();
    select(0, 19, 61);
    fireEvent.click(screen.getAllByRole("button", { name: /^Use the selected text/ })[0] as HTMLElement);
    expect(chosen().getByText("confirm the compass calibration is current")).toBeTruthy();
    expect(chosen().getByText(/synthetic-manual\.pdf, version 2 · Page 12 · 3\.2\.1/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Chosen quotes (1 of 10)" })).toBeTruthy();

    fireEvent.click(chosen().getByRole("button", { name: "Remove quote 1" }));
    expect(screen.getByRole("heading", { name: "Chosen quotes (0 of 10)" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Chosen quotes (0 of 10)" }));
  });

  it("keeps the quotes while the reviewer searches and opens something else", async () => {
    await openFirst();
    fireEvent.click(screen.getAllByRole("button", { name: /^Use the whole passage/ })[0] as HTMLElement);
    answer(found({ hits: [] }));
    await search("battery");
    expect(chosen().getByText(TEXT)).toBeTruthy();
  });

  it.each([
    ["nothing selected", 0, 0, /Select some/],
    ["only a space", 6, 7, /Select some/],
  ])("refuses %s", async (_what, start, end, message) => {
    await openFirst();
    select(0, start, end);
    fireEvent.click(screen.getAllByRole("button", { name: /^Use the selected text/ })[0] as HTMLElement);
    expect(screen.getByRole("alert").textContent).toMatch(message);
    expect(screen.getByRole("heading", { name: "Chosen quotes (0 of 10)" })).toBeTruthy();
  });

  it("refuses the same quote twice, a quote over the limit, and an eleventh", async () => {
    answer(found());
    await search();
    const long = "x".repeat(MAX_QUOTE_CHARS + 1);
    answer(doc({ passages: [passage(4), passage(5, { text: long })] }));
    click(/^Open/);
    await screen.findByRole("heading", { name: /synthetic-manual/ });
    const use = (n: number, what: "selected text" | "whole passage") =>
      fireEvent.click(screen.getAllByRole("button", { name: new RegExp(`^Use the ${what}`) })[n] as HTMLElement);

    use(1, "whole passage");
    expect(screen.getByRole("alert").textContent).toContain("4,000");
    use(0, "whole passage");
    expect(screen.queryByRole("alert")).toBeNull();
    use(0, "whole passage");
    expect(screen.getByRole("alert").textContent).toMatch(/already/);
    for (let i = 1; i < MAX_QUOTES; i += 1) {
      select(0, 0, i);
      use(0, "selected text");
    }
    expect(screen.getByRole("heading", { name: "Chosen quotes (10 of 10)" })).toBeTruthy();
    select(0, 0, 20);
    use(0, "selected text");
    expect(screen.getByRole("alert").textContent).toContain("10 quotes");
    expect(screen.getByRole("heading", { name: "Chosen quotes (10 of 10)" })).toBeTruthy();
  });

  it("has the limits of the approval itself", () => {
    const quote = (quotedText: string) => ({ sourceVersionId: VERSION, chunkId: id(4), quotedText });
    const fits = (count: number, chars: number) =>
      EvidenceQuotes.safeParse(Array.from({ length: count }, () => quote("x".repeat(chars)))).success;
    expect([fits(MAX_QUOTES, MAX_QUOTE_CHARS), fits(MAX_QUOTES + 1, 1), fits(1, MAX_QUOTE_CHARS + 1)]).toEqual([true, false, false]);
  });
});

describe("rawSlice", () => {
  it("gives the document's own text back where the box shows every line end as one character", () => {
    const raw = "one\r\ntwo\rthree\nfour \u{1F6E1}";
    const box = document.createElement("textarea");
    box.value = raw;
    const from = box.value.indexOf("two");
    expect(rawSlice(raw, from, box.value.length)).toBe("two\rthree\nfour \u{1F6E1}");
    expect(rawSlice(raw, 0, from)).toBe("one\r\n");
    expect(rawSlice(raw, 0, box.value.length)).toBe(raw);
    expect(raw.includes(rawSlice(raw, 2, from + 5))).toBe(true);
  });
});
