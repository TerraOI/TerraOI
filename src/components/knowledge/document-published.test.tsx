// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PublishedSource } from "@/platform/knowledge/document-lists";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { PublishedDocuments } from "./document-published";

const ID = "71000000-0000-4000-8000-000000000001";
const ITEM: PublishedSource = {
  sourceVersionId: ID,
  collectionName: "UAV reference",
  projectName: null,
  kind: "upload",
  filename: "synthetic.pdf",
  publishedAt: "2026-12-20T09:30:00+00:00",
  excerpt: "Synthetic text.",
  authority: "unclassified",
  authorityChoices: ["unclassified", "vendor_manual", "field_note"],
};
const fetchMock = vi.fn();
const show = (over: Partial<PublishedSource> = {}) => render(<PublishedDocuments items={[{ ...ITEM, ...over }]} />);
const choose = (value: string) => fireEvent.change(screen.getByLabelText("Kind of source"), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save: synthetic.pdf" }));
const sent = () => fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)]);
const text = () => document.body.textContent ?? "";

beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("PublishedDocuments (#708)", () => {
  it("saves the chosen value once for two clicks, and then knows it is saved", async () => {
    fetchMock.mockImplementation(async () => Response.json({ changed: true }));
    show();
    choose("vendor_manual");
    save();
    save();
    await screen.findByText("Saved as: Vendor manual.");
    save();
    expect(screen.getByRole("alert").textContent).toContain("already saved");
    choose("unclassified");
    save();
    await screen.findByText("Saved as: Not classified.");
    expect(sent()).toEqual([
      ["/api/knowledge/review/authority", { sourceVersionId: ID, authority: "vendor_manual" }],
      ["/api/knowledge/review/authority", { sourceVersionId: ID, authority: "unclassified" }],
    ]);
  });

  it.each([
    [403, "tenancy", "do not have permission"],
    [409, "rejected", "replaced or withdrawn"],
    [503, "backend_failure", "could not be confirmed"],
  ])("keeps the choice after a %i, says why, and can try again", async (status, code, words) => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code } }, { status }));
    show();
    choose("field_note");
    save();
    expect((await screen.findByRole("alert")).textContent).toContain(words);
    expect(text()).not.toContain("Saved as");
    fetchMock.mockResolvedValueOnce(Response.json({ changed: true }));
    save();
    await waitFor(() => expect(text()).toContain("Saved as: Field note."));
  });

  it("keeps a value that this reviewer may not set in the list, until they choose another", () => {
    show({ authority: "company_procedure" });
    const select = screen.getByLabelText<HTMLSelectElement>("Kind of source");
    expect([...select.options].map((option) => option.text)).toEqual(["Company procedure", "Not classified", "Vendor manual", "Field note"]);
    expect(select.value).toBe("company_procedure");
  });

  it("offers no choice to a person who may set none", () => {
    show({ authority: "regulation", authorityChoices: [] });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(text()).toContain("Regulation");
    expect(text()).toContain("another reviewer");
  });

  it("renders a file name and the text as text, and names a note by its first words", () => {
    show({ kind: "note", filename: null, excerpt: "<b>Hover</b> below the limit." });
    expect(document.querySelector("b")).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Note");
    expect(text()).toContain("<b>Hover</b> below the limit.");
  });

  it("says when there is nothing to show", () => {
    render(<PublishedDocuments items={[]} />);
    expect(text()).toContain("No published documents to show.");
  });
});
