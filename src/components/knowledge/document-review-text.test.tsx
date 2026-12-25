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
};

const pages: ReviewText[] = [
  {
    readingPage: 0,
    readingPageCount: 3,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 2, page: 3 }],
    units: [{ unitIndex: 0, page: 1, section: null, table: null, text: "Page one text.", lowOcrConfidence: false }],
  },
  {
    readingPage: 1,
    readingPageCount: 3,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 2, page: 3 }],
    units: [{ unitIndex: 1, page: 2, section: null, table: null, text: "<b>Page two</b> text.", lowOcrConfidence: false }],
  },
  {
    readingPage: 2,
    readingPageCount: 3,
    dataClass: "internal",
    textSource: "artifacts",
    lowConfidencePages: [{ readingPage: 2, page: 3 }],
    units: [{ unitIndex: 2, page: 3, section: null, table: null, text: "Page three text.", lowOcrConfidence: true }],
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
          units: [{ unitIndex: asked.readingPage, page: 2, section: null, table: null, text: `Part ${asked.readingPage + 1}.`, lowOcrConfidence: true }],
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

  it("does not offer the uploaded file", async () => {
    render(<DocumentReview items={[item]} hasMore={false} />);
    press(/^Read the full text: synthetic\.pdf/);
    await waitFor(() => expect(text()).toContain("Page one text."));
    expect(screen.queryByRole("link")).toBeNull();
    expect(text()).toContain("the file cannot be opened here");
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
