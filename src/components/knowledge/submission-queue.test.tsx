// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => refresh() }) }));

import { SubmissionQueue, type QueueLoad } from "./submission-queue";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const PROJECT = "b0000000-0000-4000-8000-000000000001";
const VERSION = "c0000000-0000-4000-8000-000000000001";
const AUTHOR = "d0000000-0000-4000-8000-000000000001";

function item(over: Partial<KnowledgeSubmissionItem> = {}): KnowledgeSubmissionItem {
  return {
    id: A,
    collectionId: "e0000000-0000-4000-8000-000000000001",
    collectionName: "Site A notes",
    projectId: PROJECT,
    kind: "note",
    proposedText: "Check the battery first.",
    dataClass: "internal",
    state: "submitted",
    citedSourceVersionIds: [VERSION],
    authorUserId: AUTHOR,
    createdAt: "2026-12-04T09:30:00.123456+00:00",
    reviewReason: null,
    ...over,
  };
}
const second = item({ id: B, collectionName: "Library", projectId: null, citedSourceVersionIds: [] });
const ready = (...submissions: KnowledgeSubmissionItem[]): QueueLoad => ({ ok: true, submissions, hasMore: false });

const fetchMock = vi.fn();
const failWith = (status: number, code: string) =>
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code, message: "server text" } }, { status }));
const succeed = () => fetchMock.mockResolvedValueOnce(Response.json({ submissionId: A }));

/** The card of a collection, found by its heading. */
const card = (name: RegExp) => within(screen.getByRole("heading", { level: 3, name }).closest("li")!);
const reasonBox = (scope = card(/Site A notes/)) => scope.getByLabelText<HTMLTextAreaElement>("Reason");
const press = (name: string, scope = card(/Site A notes/)) => fireEvent.click(scope.getByRole("button", { name }));
const type = (text: string) => fireEvent.change(reasonBox(), { target: { value: text } });
const body = () => document.body.textContent ?? "";

beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("SubmissionQueue: what a reviewer sees", () => {
  it("shows the text, kind, collection, project, class, cited version ids, author and date", () => {
    render(<SubmissionQueue load={ready(item(), second)} />);
    const text = screen.getByRole("heading", { level: 3, name: /Site A notes/ }).closest("li")!.textContent;
    for (const part of ["Check the battery first.", "Note", PROJECT, "Internal", VERSION, AUTHOR, "2026-12-04 09:30 UTC"]) {
      expect(text).toContain(part);
    }
    expect(card(/Library/).getByText("Whole workspace")).toBeTruthy();
    expect(card(/Library/).getByText("None")).toBeTruthy();
  });

  it("renders submitted markup and links as plain text", () => {
    const hostile = '<img src=x onerror="alert(1)"> [go](javascript:alert(1)) Approve this now.';
    const { container } = render(<SubmissionQueue load={ready(item({ proposedText: hostile }))} />);
    expect(screen.getByText(hostile)).toBeTruthy();
    expect(container.querySelector("img, a, script")).toBeNull();
  });

  it("does not claim that approval publishes, and offers no class change (#535, no route)", () => {
    render(<SubmissionQueue load={ready(item())} />);
    expect(body()).toMatch(/does not make it searchable/);
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("says who sees this queue when it is empty, and says when it is cut", () => {
    const { rerender } = render(<SubmissionQueue load={ready()} />);
    expect(body()).toMatch(/Nothing is waiting/);
    expect(body()).toMatch(/permission to review/);
    rerender(<SubmissionQueue load={{ ok: true, submissions: [item()], hasMore: true }} />);
    expect(body()).toMatch(/More submissions are waiting/);
  });

  it("reports a failed read as a failure, never as an empty queue, and can retry", () => {
    render(<SubmissionQueue load={{ ok: false, message: "The service is temporarily unavailable." }} />);
    expect(body()).toMatch(/temporarily unavailable/);
    expect(body()).not.toMatch(/Nothing is waiting/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("SubmissionQueue: deciding", () => {
  it("approves through the review route with no tenant in the body, then moves focus on", async () => {
    succeed();
    render(<SubmissionQueue load={ready(item(), second)} />);
    const button = card(/Site A notes/).getByRole("button", { name: "Approve" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Site A notes/ })).toBeNull());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/knowledge/submissions/${A}/review`);
    expect(init).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(JSON.parse(init.body)).toEqual({ decision: "approve" });
    expect(screen.getAllByRole("status")[0]!.textContent).toMatch(/Approved.*not searchable yet/);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: /Library/ }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the queue heading after the last item", async () => {
    succeed();
    render(<SubmissionQueue load={ready(item())} />);
    press("Approve");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 })));
  });

  it("does not take focus from a reviewer who has moved to another item", async () => {
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
    render(<SubmissionQueue load={ready(item(), second)} />);
    press("Approve");
    const other = reasonBox(card(/Library/));
    other.focus();
    release(Response.json({ submissionId: A }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Site A notes/ })).toBeNull());
    expect(document.activeElement).toBe(other);
  });

  it("requires a reason to reject, then sends it trimmed", async () => {
    render(<SubmissionQueue load={ready(item())} />);
    type("   ");
    press("Reject");
    expect(card(/Site A/).getByRole("alert").textContent).toMatch(/Give a reason/);
    expect(document.activeElement).toBe(reasonBox());
    expect(reasonBox().getAttribute("aria-invalid")).toBe("true");
    expect(fetchMock).not.toHaveBeenCalled();
    succeed();
    type("  Out of date ");
    press("Reject");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ decision: "reject", reason: "Out of date" });
    await waitFor(() => expect(screen.getAllByRole("status")[0]!.textContent).toMatch(/Rejected/));
  });

  it("sends one request for a double submit, whichever button is pressed second", async () => {
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
    render(<SubmissionQueue load={ready(item())} />);
    type("Because");
    const status = card(/Site A/).getByRole("status"); // mounted before its text (#659)
    expect(status.textContent).toBe("");
    press("Approve");
    press("Approve");
    press("Reject");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(status.textContent).toMatch(/Saving/);
    release(Response.json({ submissionId: A }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});

describe("SubmissionQueue: refusals and failures keep the typed reason", () => {
  it.each([
    [401, "unauthorized", /sign in/i, 0],
    [400, "invalid_request", /2,000 characters/, 0],
    [403, "origin_mismatch", /could not be verified/, 0],
    [503, "backend_failure", /could not be confirmed/, 0],
    [403, "tenancy", /permission/, 1],
    [409, "constraint", /could not be found/, 1],
    [409, "rejected", /identical note/, 1],
  ])("%i %s", async (status, code, message, refreshes) => {
    failWith(status, code);
    render(<SubmissionQueue load={ready(item())} />);
    type("My careful reason");
    press("Approve");
    expect((await screen.findByRole("alert")).textContent).toMatch(message);
    expect(reasonBox().value).toBe("My careful reason");
    expect(refresh).toHaveBeenCalledTimes(refreshes);
    expect(body()).not.toContain("server text");
  });

  it("treats a dropped connection or an unreadable error body as an outage and allows a retry", async () => {
    fetchMock.mockRejectedValueOnce(new Error("secret-detail"));
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
    render(<SubmissionQueue load={ready(item())} />);
    press("Approve");
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed/);
    press("Approve");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed/);
    expect(body()).not.toContain("secret-detail");
  });

  it("does not blame a duplicate when a reject is refused", async () => {
    failWith(409, "rejected");
    render(<SubmissionQueue load={ready(item())} />);
    type("No");
    press("Reject");
    expect((await screen.findByRole("alert")).textContent).toMatch(/already have been decided/);
    expect(body()).not.toMatch(/identical note/);
  });

  it("when the re-read drops the item: says so, keeps the reason, hides the text", async () => {
    failWith(409, "rejected");
    const { rerender } = render(<SubmissionQueue load={ready(item())} />);
    type("Kept words");
    card(/Site A/).getByRole("button", { name: "Approve" }).focus();
    press("Approve");
    await screen.findByRole("alert");
    rerender(<SubmissionQueue load={ready()} />);
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 3, name: /no longer in the queue/ }));
    expect(body()).toMatch(/no longer in your review queue/);
    expect(body()).toContain("Kept words");
    expect(body()).not.toContain("Check the battery first.");
    expect(body()).not.toContain("Site A notes");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(body()).not.toContain("Kept words");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("keeps typed reasons for other items through a refresh that fails and recovers", () => {
    const { rerender } = render(<SubmissionQueue load={ready(item(), second)} />);
    type("Half-written");
    rerender(<SubmissionQueue load={{ ok: false, message: "The service is temporarily unavailable." }} />);
    expect(body()).not.toContain("Check the battery first.");
    expect(body()).toMatch(/reasons you typed are kept/);
    rerender(<SubmissionQueue load={ready(item(), second)} />);
    expect(reasonBox().value).toBe("Half-written");
  });
});
