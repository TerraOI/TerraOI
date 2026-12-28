// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ReviewQueueItem } from "@/platform/knowledge/document-lists";
import type { ReviewText } from "@/platform/knowledge/review-text";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { DocumentReview } from "./document-review";

/** #848: a reviewer reads a waiting document's full extracted text, page by page. */

const A = "71000000-0000-4000-8000-000000000001";
const fetchMock = vi.fn();

const item: ReviewQueueItem = {
  sourceVersionId: A,
  collectionName: "UAV reference",
  projectName: null,
  kind: "upload",
  filename: "synthetic.pdf",
  dataClass: "internal",
  createdAt: "2026-12-20T09:30:00+00:00",
  lowOcrConfidence: true,
  approved: false,
  mayDecide: true,
  passageCount: 3,
  excerpt: "Start of page one.",
  earlierCopy: null,
  textMissing: null,
  contentMayBeMissing: false,
  includesHidden: false,
  authority: "unclassified",
  authorityChoices: ["unclassified"],
};

const pages: ReviewText[] = [
  {
    readingPage: 0,
    readingPageCount: 3,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 2, page: 3 }],
    textCuts: [],
    units: [{ unitIndex: 0, page: 1, section: null, table: null, text: "Page one text.", lowOcrConfidence: false, includesHidden: false }],
  },
  {
    readingPage: 1,
    readingPageCount: 3,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 2, page: 3 }],
    textCuts: [],
    units: [{ unitIndex: 1, page: 2, section: null, table: null, text: "<b>Page two</b> text.", lowOcrConfidence: false, includesHidden: false }],
  },
  {
    readingPage: 2,
    readingPageCount: 3,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 2, page: 3 }],
    textCuts: [],
    units: [{ unitIndex: 2, page: 3, section: null, table: null, text: "Page three text.", lowOcrConfidence: true, includesHidden: false }],
  },
];

const text = () => document.body.textContent ?? "";
const press = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    if (url === "/api/knowledge/review/text") {
      const asked = JSON.parse(String(init.body)) as { readingPage: number };
      return Response.json(pages[asked.readingPage]);
    }
    return Response.json({});
  });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("DocumentReview full text (#848)", () => {
  it("lets a reviewer read every page of the extracted text before deciding", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    press(/^Next page/);
    await waitFor(() => expect(text()).toContain("<b>Page two</b> text."));
    expect(document.querySelector("b")).toBeNull();
    press(/^Next page/);
    await waitFor(() => expect(text()).toContain("Page three text."));
    expect(screen.getByRole("button", { name: /^Next page/ }).getAttribute("aria-disabled")).toBe("true");
    press(/^Previous page/);
    await waitFor(() => expect(text()).toContain("<b>Page two</b> text."));
    const asked = fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body))]);
    expect(asked).toEqual([
      ["/api/knowledge/review/text", { sourceVersionId: A, readingPage: 0 }],
      ["/api/knowledge/review/text", { sourceVersionId: A, readingPage: 1 }],
      ["/api/knowledge/review/text", { sourceVersionId: A, readingPage: 2 }],
      ["/api/knowledge/review/text", { sourceVersionId: A, readingPage: 1 }],
    ]);
    expect(screen.getByRole("button", { name: /^Approve and publish: synthetic\.pdf/ })).toBeTruthy();
  });

  it("lists a long document page once when it fills several reading pages", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === "/api/knowledge/review/text") {
        const asked = JSON.parse(String(init.body)) as { readingPage: number };
        return Response.json({
          readingPage: asked.readingPage,
          readingPageCount: 3,
          dataClass: "internal",
          textSource: "artifacts",
          lowConfidencePages: [
            { readingPage: 0, page: 2 },
            { readingPage: 1, page: 2 },
            { readingPage: 2, page: 2 },
          ],
          textCuts: [],
          units: [{ unitIndex: asked.readingPage, page: 2, section: null, table: null, text: `Part ${asked.readingPage + 1}.`, lowOcrConfidence: true, includesHidden: false }],
        });
      }
      return Response.json({});
    });
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Part 1."));
    expect(text()).toContain("Low OCR confidence on page 2.");
    expect(text()).not.toContain("page 2, page 2");
    expect(screen.getAllByRole("button", { name: /^Page 2/ })).toHaveLength(1);
  });

  it("names the pages that had low OCR confidence", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    expect(text()).toContain("Low OCR confidence on page 3.");
    press(/^Page 3/);
    await waitFor(() => expect(text()).toContain("Page three text."));
    expect(text()).toContain("This page had low OCR confidence.");
  });

  const withCuts = (textCuts: ReviewText["textCuts"]) =>
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const asked = JSON.parse(String(init.body)) as { readingPage: number };
      return Response.json({ ...pages[asked.readingPage], textCuts });
    });

  it("says which page lost text, before the approve button, to a screen reader too (#876)", async () => {
    withCuts([{ readingPage: 1, page: 2, certain: true }]);
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    const notice = await screen.findByText(/^Some of this document's text is missing\. It was cut on page 2\./);
    const heading = screen.getByRole("heading", { name: /Full text, page 1/ });
    expect(heading.getAttribute("aria-describedby")).toBe(notice.id);
    const approve = screen.getByRole("button", { name: /^Approve and publish/ });
    expect(notice.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(approve.getAttribute("aria-disabled")).toBe("false");
    expect(text()).not.toContain("The rest of this page is missing.");
    press(/^Page 2/);
    await waitFor(() => expect(text()).toContain("<b>Page two</b> text."));
    const announced = screen.getAllByRole("status").map((status) => status.textContent);
    expect(announced.some((message) => message?.includes("The rest of this page is missing."))).toBe(true);
    expect(screen.getAllByText("The rest of this page is missing.")).toHaveLength(1);
  });

  it("says nothing of missing text when none was cut (#876)", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    expect(text()).not.toMatch(/missing/);
    expect(screen.getByRole("heading", { name: /Full text, page 1/ }).hasAttribute("aria-describedby")).toBe(false);
  });

  it.each([
    ["a cut with no recorded page", [{ readingPage: null, page: null, certain: true }], /^Some of this document's text is missing\. It is not recorded where it was cut\./],
    ["a page that may have been cut", [{ readingPage: 0, page: 1, certain: false }], /^Some of this document's text may be missing\. It may have been cut on page 1\./],
    [
      "a cut page and more that may be cut",
      [{ readingPage: 0, page: 1, certain: true }, { readingPage: null, page: null, certain: false }],
      /It was cut on page 1\. It is not recorded whether more was cut\./,
    ],
    ["a document with no record of cuts", [{ readingPage: null, page: null, certain: false }], /^Some of this document's text may be missing\. It is not recorded whether it was cut\./],
  ])("does not show %s as complete (#876)", async (_name, textCuts, expected) => {
    withCuts(textCuts);
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    expect(await screen.findByText(expected)).toBeTruthy();
  });

  it("opens the part that was cut, of a page that fills several (#876)", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const asked = JSON.parse(String(init.body)) as { readingPage: number };
      return Response.json({
        ...pages[asked.readingPage],
        lowConfidencePages: [{ readingPage: 0, page: 2 }],
        textCuts: [
          { readingPage: 1, page: 2, certain: true },
          { readingPage: 2, page: 3, certain: false },
        ],
      });
    });
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    expect(await screen.findByText(/It was cut on page 2\. It may also have been cut on page 3\./)).toBeTruthy();
    press(/^Page 2/);
    await waitFor(() => expect(text()).toContain("The rest of this page is missing."));
    press(/^Page 3/);
    await waitFor(() => expect(text()).toContain("The rest of this page may be missing."));
  });

  it.each([
    ["upload", "Open the file"],
    ["note", "Ask for the original"],
  ] as const)("the text of a cut %s says: %s (#848)", async (kind, advice) => {
    withCuts([{ readingPage: 1, page: 2, certain: true }]);
    render(<DocumentReview items={[{ ...item, kind }]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    expect(await screen.findByText(new RegExp(`It was cut on page 2\\..*${advice} and compare before you approve\\.`))).toBeTruthy();
  });

  it("moves focus to the reader heading, and back to Read the full text when it closes", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    const opener = screen.getByRole("button", { name: /^Read the full text: synthetic\.pdf/ });
    opener.focus();
    press(/^Read the full text: synthetic\.pdf/);
    const heading = await screen.findByRole("heading", { name: /Full text, page 1/ });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    press(/^Close the full text/);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Read the full text: synthetic\.pdf/ })));
  });

  it("shows an error, and keeps the page on screen, when the answer is for another reading page (#887)", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    fetchMock.mockResolvedValueOnce(Response.json(pages[2]));
    press(/^Next page/);
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be read/);
    expect(text()).toContain("Page one text.");
    expect(text()).not.toContain("Page three text.");
  });

  it("asks for nothing before the first reading page (#887)", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    expect(screen.getByRole("button", { name: /^Previous page/ }).getAttribute("aria-disabled")).toBe("true");
    press(/^Previous page/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks for nothing after the last reading page (#887)", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    press(/^Page 3/);
    await waitFor(() => expect(text()).toContain("Page three text."));
    expect(screen.getByRole("button", { name: /^Next page/ }).getAttribute("aria-disabled")).toBe("true");
    press(/^Next page/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("says so when the full text cannot be read", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: { code: "forbidden", message: "server text" } }, { status: 403 }));
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("You do not have permission to review this document."));
    expect(text()).not.toContain("server text");
  });
});

describe("hidden cells in the full text (#463)", () => {
  it("says so beside each part that holds one, and beside no other", async () => {
    const part = (unitIndex: number, table: string | null, words: string, includesHidden: boolean) =>
      ({ unitIndex, page: null, section: null, table, text: words, lowOcrConfidence: false, includesHidden });
    const page: ReviewText = {
      ...pages[0]!,
      readingPageCount: 1,
      lowConfidencePages: [],
      units: [part(0, "Specs!A2", "seen", false), part(1, "Specs!A3", "unseen", true), part(2, null, "no address", true)],
    };
    fetchMock.mockImplementation(async () => Response.json(page));
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("unseen"));
    const partOf = (words: string) => screen.getByText(words, { exact: true }).parentElement?.textContent;
    expect(partOf("seen")).toBe("Specs!A2seen");
    expect(partOf("unseen")).toBe("Specs!A3Includes hidden cellsunseen");
    expect(partOf("no address")).toBe("Includes hidden cellsno address");
  });
});
