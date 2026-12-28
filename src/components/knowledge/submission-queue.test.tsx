// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { ReviewKnowledgeSubmissionRequest } from "@/contracts/knowledge-submission";
import type { TenantContext } from "@/contracts/tenant-context";
import { submissionUnavailableResponse } from "@/platform/knowledge/submission-adapters";
import { handleReviewSubmission, type SubmissionDeps } from "@/platform/knowledge/submission-handlers";
import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";
import type { KnowledgeSubmissionNames } from "@/platform/knowledge/submission-names";
import type { SubmissionRpcFailureKind } from "@/platform/knowledge/submission-rpc";
import type { TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";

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
    earlierCopy: null,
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
  it("says that an identical note or document was rejected or revoked before, when, and where (#683)", () => {
    const at = "2026-12-01T23:30:00+00:00";
    render(
      <SubmissionQueue
        owner="member-a"
        load={ready(
          item({ earlierCopy: { outcome: "rejected", at, collectionName: "<b>GPR</b> reference" } }),
          { ...second, earlierCopy: { outcome: "revoked", at, collectionName: "UAV reference" } },
        )}
      />,
    );
    expect(body()).toContain("An identical note or document was rejected on 1 Dec 2026 in <b>GPR</b> reference.");
    expect(body()).toContain("An identical note or document was revoked on 1 Dec 2026 in UAV reference.");
    expect(document.querySelector("b")).toBeNull();
  });

  it("says nothing about earlier copies when there is none (#683)", () => {
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    expect(body()).not.toContain("identical");
  });

  it("shows the text, kind, collection, project, class, cited version ids, author and date", () => {
    render(<SubmissionQueue owner="member-a" load={ready(item(), second)} />);
    const text = screen.getByRole("heading", { level: 3, name: /Site A notes/ }).closest("li")!.textContent;
    for (const part of ["Check the battery first.", "Note", PROJECT, "Internal", VERSION, AUTHOR, "2026-12-04 09:30 UTC"]) {
      expect(text).toContain(part);
    }
    expect(card(/Library/).getByText("Whole workspace")).toBeTruthy();
    expect(card(/Library/).getByText("None")).toBeTruthy();
  });

  describe("names (#824)", () => {
    const HIDDEN = "c0000000-0000-4000-8000-000000000002";
    const named = (over: Partial<KnowledgeSubmissionNames> = {}): KnowledgeSubmissionNames => ({
      submissionId: A,
      authorName: "Company1 Field",
      projectName: "Site A survey",
      citedSources: [
        { sourceVersionId: VERSION, readable: true, sourceTitle: "synthetic-manual.pdf", sourceKind: "upload", versionNumber: 2 },
        { sourceVersionId: HIDDEN, readable: false, sourceTitle: null, sourceKind: null, versionNumber: null },
      ],
      ...over,
    });

    it("shows the author's and the project's names in the review queue", () => {
      render(<SubmissionQueue owner="member-a" load={ready(item())} names={[named()]} />);
      const scope = card(/Site A notes/);
      expect(scope.getByText("Company1 Field")).toBeTruthy();
      expect(scope.getByText("Site A survey")).toBeTruthy();
      expect(body()).not.toContain(`User id ${AUTHOR}`);
      expect(body()).not.toContain(`Project id ${PROJECT}`);
    });

    it("shows a readable cited version's source title, and no title for one the reviewer may not read", () => {
      const { container } = render(
        <SubmissionQueue
          owner="member-a"
          load={ready(item({ citedSourceVersionIds: [VERSION, HIDDEN] }))}
          names={[named()]}
        />,
      );
      const scope = card(/Site A notes/);
      expect(scope.getByText(/synthetic-manual\.pdf/)).toBeTruthy();
      expect(scope.getByText(/Source not available to you/)).toBeTruthy();
      expect(container.querySelector("a")).toBeNull();
    });

    it("names a readable source that has no stored title by its kind", () => {
      render(
        <SubmissionQueue
          owner="member-a"
          load={ready(item())}
          names={[
            named({
              citedSources: [
                { sourceVersionId: VERSION, readable: true, sourceTitle: null, sourceKind: "note", versionNumber: 1 },
              ],
            }),
          ]}
        />,
      );
      expect(card(/Site A notes/).getByText("Note, version 1")).toBeTruthy();
    });

    it("does not show a title for a cited version the names read did not return", () => {
      render(
        <SubmissionQueue
          owner="member-a"
          load={ready(item({ citedSourceVersionIds: [HIDDEN] }))}
          names={[named({ citedSources: [] })]}
        />,
      );
      expect(card(/Site A notes/).getByText(/Source not available to you/)).toBeTruthy();
      expect(body()).not.toContain("synthetic-manual.pdf");
    });

    it("keeps the author id when the names read succeeds without a name", () => {
      render(<SubmissionQueue owner="member-a" load={ready(item())} names={[named({ authorName: null })]} />);
      expect(card(/Site A notes/).getByText(`Name not available (user id ${AUTHOR})`)).toBeTruthy();
      expect(body()).not.toContain("Name not recorded");
    });

    it("keeps the project id when the names read succeeds without a project name", () => {
      render(<SubmissionQueue owner="member-a" load={ready(item())} names={[named({ projectName: null })]} />);
      expect(card(/Site A notes/).getByText(`Project name unavailable (${PROJECT})`)).toBeTruthy();
    });

    it("renders a hostile source title as plain text", () => {
      const hostile = '<img src=x onerror="alert(1)">';
      const { container } = render(
        <SubmissionQueue
          owner="member-a"
          load={ready(item())}
          names={[
            named({
              citedSources: [
                { sourceVersionId: VERSION, readable: true, sourceTitle: hostile, sourceKind: "upload", versionNumber: 1 },
              ],
            }),
          ]}
        />,
      );
      expect(body()).toContain(hostile);
      expect(container.querySelector("img")).toBeNull();
    });
  });

  it("labels a note saved from chat as text from the chat, not as a checked answer (#747 N1)", () => {
    render(<SubmissionQueue owner="member-a" load={ready(item({ kind: "answer" }))} />);
    expect(screen.getByText("Saved from chat")).toBeTruthy();
    expect(screen.queryByText("Saved answer")).toBeNull();
  });

  it("lists a source version cited twice once", () => {
    render(<SubmissionQueue owner="member-a" load={ready(item({ citedSourceVersionIds: [VERSION, VERSION] }))} />);
    expect(screen.getAllByText(VERSION)).toHaveLength(1);
  });

  it("renders submitted markup and links as plain text", () => {
    const hostile = '<img src=x onerror="alert(1)"> [go](javascript:alert(1)) Approve this now.';
    const { container } = render(<SubmissionQueue owner="member-a" load={ready(item({ proposedText: hostile }))} />);
    expect(screen.getByText(hostile)).toBeTruthy();
    expect(container.querySelector("img, a, script")).toBeNull();
  });

  it("says that a second review may follow, and offers no class change (#535, no route)", () => {
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    expect(body()).toMatch(/In some collections it then also waits under Review documents/);
    expect(body()).not.toMatch(/not (make it )?searchable/);
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("says who sees this queue when it is empty, and says when it is cut", () => {
    const { rerender } = render(<SubmissionQueue owner="member-a" load={ready()} />);
    expect(body()).toMatch(/Nothing is waiting/);
    expect(body()).toMatch(/permission to review/);
    rerender(<SubmissionQueue owner="member-a" load={{ ok: true, submissions: [item()], hasMore: true }} />);
    expect(body()).toMatch(/More submissions are waiting/);
  });

  it("reports a failed read as a failure, never as an empty queue, and can retry", () => {
    render(<SubmissionQueue owner="member-a" load={{ ok: false, message: "The service is temporarily unavailable." }} />);
    expect(body()).toMatch(/temporarily unavailable/);
    expect(body()).not.toMatch(/Nothing is waiting/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("SubmissionQueue: deciding", () => {
  it("approves through the review route with no tenant in the body, then moves focus on", async () => {
    succeed();
    render(<SubmissionQueue owner="member-a" load={ready(item(), second)} />);
    const button = card(/Site A notes/).getByRole("button", { name: "Approve" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Site A notes/ })).toBeNull());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/knowledge/submissions/${A}/review`);
    expect(init).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(JSON.parse(init.body)).toEqual({ decision: "approve" });
    expect(screen.getAllByRole("status")[0]!.textContent).toBe("Approved. The note is now being processed.");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: /Library/ }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the queue heading after the last item", async () => {
    succeed();
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    press("Approve");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 })));
  });

  it("does not take focus from a reviewer who has moved to another item", async () => {
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
    render(<SubmissionQueue owner="member-a" load={ready(item(), second)} />);
    press("Approve");
    const other = reasonBox(card(/Library/));
    other.focus();
    release(Response.json({ submissionId: A }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Site A notes/ })).toBeNull());
    expect(document.activeElement).toBe(other);
  });

  it("requires a reason to reject, then sends it trimmed", async () => {
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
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
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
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
  // Each answer comes from the real route handler, so a renamed code fails here (review B-m3).
  const context = { organisationId: "f0000000-0000-4000-8000-000000000001", userId: AUTHOR } as TenantContext;
  const blocked = (reason: TenantFailureReason) => ({ resolveContext: async () => ({ ok: false as const, reason }) });
  const rpc = (kind: Exclude<SubmissionRpcFailureKind, "audience_refused">) => ({
    client: { review: async () => ({ ok: false, kind, message: "server text" }) } as unknown as SubmissionDeps["client"],
  });
  const review = (over: Partial<SubmissionDeps>, init: RequestInit = {}) =>
    handleReviewSubmission(
      new Request("https://company1.terraoi.app/api/knowledge/submissions/x/review", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://company1.terraoi.app" },
        body: JSON.stringify({ decision: "approve" }),
        ...init,
      }),
      {
        resolveContext: async () => ({ ok: true, context }),
        accessToken: async () => "token",
        ...rpc("rejected"),
        ...over,
      },
      A,
    );
  const json = { "content-type": "application/json" };
  const origin = "https://company1.terraoi.app";

  it.each<[string, number, () => Promise<Response>, RegExp, number]>([
    ["unauthorized", 401, () => review(blocked("no_session")), /sign in/i, 0],
    ["forbidden", 403, () => review(blocked("membership_not_active")), /permission/, 1],
    ["internal_error", 503, () => review(blocked("backend_failure")), /could not be confirmed/, 0],
    ["origin_mismatch", 403, () => review({}, { headers: json }), /could not be verified/, 0],
    ["invalid_request", 400, () => review({}, { body: "{}" }), /not accepted/, 0],
    ["payload_too_large", 413, () => review({}, { headers: { ...json, origin, "content-length": "999999" } }), /not accepted/, 0],
    ["validation", 400, () => review(rpc("validation")), /not accepted/, 0],
    ["tenancy", 403, () => review(rpc("tenancy")), /permission/, 1],
    ["constraint", 409, () => review(rpc("constraint")), /could not be found/, 1],
    ["rejected", 409, () => review(rpc("rejected")), /could not be approved.*You can then reject it\.$/, 1],
    ["identical_note", 409, () => review(rpc("identical_note")), /^An identical note is already in this collection\.$/, 0],
    ["backend_failure", 503, () => review(rpc("backend_failure")), /could not be confirmed/, 0],
    ["not_configured", 503, () => review(rpc("not_configured")), /could not be confirmed/, 0],
    ["submissions_unavailable", 503, async () => submissionUnavailableResponse(), /could not be confirmed/, 0],
  ])("%s (%i)", async (code, status, respond, message, refreshes) => {
    const response = await respond();
    expect(response.status).toBe(status);
    expect((await response.clone().json()).error.code).toBe(code);
    fetchMock.mockResolvedValueOnce(response);
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    type("My careful reason");
    press("Approve");
    expect((await screen.findByRole("alert")).textContent).toMatch(message);
    expect(reasonBox().value).toBe("My careful reason");
    expect(refresh).toHaveBeenCalledTimes(refreshes);
    expect(body()).not.toContain("server text");
  });

  it("states the contract's length limit and stops a longer reason before sending it", () => {
    const accepts = (length: number) =>
      ReviewKnowledgeSubmissionRequest.safeParse({ decision: "reject", reason: "x".repeat(length) }).success;
    expect([accepts(2000), accepts(2001)]).toEqual([true, false]);
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    expect(card(/Site A/).getByText(/At most 2,000 characters/)).toBeTruthy();
    type("x".repeat(2001));
    press("Approve");
    expect(card(/Site A/).getByRole("alert").textContent).toMatch(/2,000 characters/);
    expect(document.activeElement).toBe(reasonBox());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the confirmation beside the outage text when the re-read fails", async () => {
    succeed();
    const { rerender } = render(<SubmissionQueue owner="member-a" load={ready(item(), second)} />);
    press("Approve");
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    rerender(<SubmissionQueue owner="member-a" load={{ ok: false, message: "Unavailable." }} />);
    expect(screen.getByRole("status").textContent).toMatch(/Approved\..*Unavailable\./);
  });

  it("does not focus a reason box again when its card returns with an old error (B-n1)", () => {
    const { rerender } = render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    press("Reject");
    expect(document.activeElement).toBe(reasonBox());
    rerender(<SubmissionQueue owner="member-a" load={{ ok: false, message: "Unavailable." }} />);
    const heading = screen.getByRole("heading", { level: 2 });
    expect(document.activeElement).toBe(heading);
    rerender(<SubmissionQueue owner="member-a" load={ready(item())} />);
    expect(card(/Site A/).getByRole("alert").textContent).toMatch(/Give a reason/);
    expect(document.activeElement).toBe(heading);
    press("Reject"); // the same error, given again, is new
    expect(document.activeElement).toBe(reasonBox());
  });

  it("keeps the keyboard in the queue when a failed read removes the cards, but not on first load", () => {
    const failed: QueueLoad = { ok: false, message: "Unavailable." };
    const first = render(<SubmissionQueue owner="member-a" load={failed} />);
    expect(document.activeElement).toBe(document.body);
    first.unmount();
    const { rerender } = render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    reasonBox().focus();
    rerender(<SubmissionQueue owner="member-a" load={failed} />);
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
    screen.getByRole("button", { name: "Try again" }).focus();
    rerender(<SubmissionQueue owner="member-a" load={ready(item())} />);
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("treats a dropped connection or an unreadable error body as an outage and allows a retry", async () => {
    fetchMock.mockRejectedValueOnce(new Error("secret-detail"));
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    press("Approve");
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed/);
    press("Approve");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed/);
    expect(body()).not.toContain("secret-detail");
  });

  it.each(["Approve", "Reject"])("does not blame a duplicate for another refusal of %s (#683)", async (button) => {
    failWith(409, "rejected");
    render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    type("No");
    press(button);
    expect((await screen.findByRole("alert")).textContent).toMatch(/already have been decided/);
    expect(body()).not.toMatch(/identical note/);
  });

  it("when the re-read drops the item: says so, keeps the reason, hides the text", async () => {
    failWith(409, "rejected");
    const { rerender } = render(<SubmissionQueue owner="member-a" load={ready(item())} />);
    type("Kept words");
    card(/Site A/).getByRole("button", { name: "Approve" }).focus();
    press("Approve");
    await screen.findByRole("alert");
    rerender(<SubmissionQueue owner="member-a" load={ready()} />);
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
    const { rerender } = render(<SubmissionQueue owner="member-a" load={ready(item(), second)} />);
    type("Half-written");
    rerender(<SubmissionQueue owner="member-a" load={{ ok: false, message: "The service is temporarily unavailable." }} />);
    expect(body()).not.toContain("Check the battery first.");
    expect(body()).toMatch(/reasons you typed are kept/);
    rerender(<SubmissionQueue owner="member-a" load={ready(item(), second)} />);
    expect(reasonBox().value).toBe("Half-written");
  });
});
