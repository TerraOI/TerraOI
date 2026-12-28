// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";

import { OwnSubmissions } from "./own-submissions";

afterEach(cleanup);

const row = (n: number, over: Partial<KnowledgeSubmissionItem>): KnowledgeSubmissionItem => ({
  id: `a0000000-0000-4000-8000-00000000000${n}`,
  collectionId: "e0000000-0000-4000-8000-000000000001",
  collectionName: `Collection ${n}`,
  projectId: null,
  kind: "correction",
  proposedText: "<b>Mine</b>",
  dataClass: "internal",
  state: "submitted",
  citedSourceVersionIds: [],
  authorUserId: null,
  createdAt: "2026-12-04T09:30:00+00:00",
  reviewReason: null,
  earlierCopy: null,
  ...over,
});
const text = (n: number) =>
  screen.getByRole("heading", { level: 3, name: new RegExp(`Collection ${n}`) }).closest("li")!.textContent;

describe("OwnSubmissions", () => {
  it("shows the project's name and a readable cited source's title (#824)", () => {
    const project = "b0000000-0000-4000-8000-000000000001";
    const version = "c0000000-0000-4000-8000-000000000001";
    render(
      <OwnSubmissions
        load={{
          ok: true,
          hasMore: false,
          submissions: [row(1, { projectId: project, citedSourceVersionIds: [version] })],
        }}
        names={[
          {
            submissionId: row(1, {}).id,
            authorName: null,
            projectName: "Site A survey",
            citedSources: [
              { sourceVersionId: version, readable: true, sourceTitle: "synthetic-manual.pdf", sourceKind: "upload", versionNumber: 1 },
            ],
          },
        ]}
      />,
    );
    expect(text(1)).toContain("Site A survey");
    expect(text(1)).toContain("synthetic-manual.pdf, version 1");
    expect(text(1)).not.toContain(project);
  });

  it("shows each state, and the review reason when there is one", () => {
    render(
      <OwnSubmissions
        load={{
          ok: true,
          hasMore: true,
          submissions: [
            row(1, {}),
            row(2, { state: "rejected", reviewReason: "Out of <i>date</i>" }),
            row(3, { state: "approved" }),
            row(4, { state: "withdrawn" }),
          ],
        }}
      />,
    );
    expect(text(1)).toMatch(/Waiting for review/);
    expect(text(1)).not.toMatch(/Review reason/);
    expect(text(1)).toContain("<b>Mine</b>");
    expect(text(2)).toMatch(/Rejected/);
    expect(text(2)).toContain("Out of <i>date</i>");
    // #535: the stored state does not say whether the document's own review is done, so the row does not either.
    expect(text(3)).toMatch(/Approved/);
    expect(text(3)).not.toMatch(/searchable/);
    expect(document.body.textContent).toMatch(/chat can use an approved submission once it is processed/i);
    expect(text(4)).toMatch(/Withdrawn/);
    expect(document.body.textContent).toMatch(/Older submissions are not shown/);
    // No author row and no action: there is no withdraw route on main.
    expect(document.body.textContent).not.toMatch(/Author/);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells an empty list from a failed read", () => {
    const { rerender } = render(<OwnSubmissions load={{ ok: true, hasMore: false, submissions: [] }} />);
    expect(document.body.textContent).toMatch(/no submissions to show/);
    rerender(<OwnSubmissions load={{ ok: false, message: "Unavailable." }} />);
    expect(screen.getByRole("status").textContent).toBe("Unavailable.");
    expect(document.body.textContent).not.toMatch(/no submissions to show/);
  });
});
