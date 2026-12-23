// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UploadResult, UploadStateRead, UploadStep } from "./document-upload-client";

const uploadDocument = vi.fn<(input: { file: File; collectionId: string; idempotencyKey: string }, onStep: (s: UploadStep) => void) => Promise<UploadResult>>();
const readUploadState = vi.fn<(id: string) => Promise<UploadStateRead>>();
vi.mock("./document-upload-client", async (original) => ({
  ...(await original<typeof import("./document-upload-client")>()),
  uploadDocument: (...args: Parameters<typeof uploadDocument>) => uploadDocument(...args),
  readUploadState: (id: string) => readUploadState(id),
}));

import { DocumentUpload } from "./document-upload";

const OPEN = { id: "51000000-0000-4000-8000-000000000001", name: "UAV reference", dataClass: "public" as const, projectName: null };
const SITE = { id: "51000000-0000-4000-8000-000000000002", name: "Site A data", dataClass: "client_confidential" as const, projectName: "Site A" };
const text = () => document.body.textContent ?? "";

function choose(name = "synthetic.pdf", content = "synthetic") {
  fireEvent.change(screen.getByLabelText("File"), { target: { files: [new File([content], name)] } });
}
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  uploadDocument.mockResolvedValue({ ok: true, uploadId: "u1", alreadyUploaded: false });
  readUploadState.mockResolvedValue({ kind: "state", state: "awaiting_review", label: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  uploadDocument.mockReset();
  readUploadState.mockReset();
});

describe("DocumentUpload", () => {
  it("sends the chosen file to the chosen collection and shows where it is", async () => {
    render(<DocumentUpload collections={[OPEN, SITE]} />);
    fireEvent.change(screen.getByLabelText("Collection"), { target: { value: SITE.id } });
    choose();
    press("Upload");
    await screen.findByText("Waiting for a reviewer");
    const [input] = uploadDocument.mock.calls[0]!;
    expect(input.collectionId).toBe(SITE.id);
    expect(input.file.name).toBe("synthetic.pdf");
    expect(input.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("synthetic.pdf");
  });

  it("makes the member choose when there is more than one collection, and says who can read it", () => {
    render(<DocumentUpload collections={[OPEN, SITE]} />);
    choose();
    press("Upload");
    expect(screen.getByRole("alert").textContent).toContain("Choose a collection");
    expect(uploadDocument).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Collection"), { target: { value: SITE.id } });
    expect(text()).toContain("Client confidential");
    expect(text()).toContain("members of Site A");
  });

  it("chooses the only collection by itself", async () => {
    render(<DocumentUpload collections={[OPEN]} />);
    choose();
    press("Upload");
    await waitFor(() => expect(uploadDocument.mock.calls[0]![0].collectionId).toBe(OPEN.id));
  });

  it("refuses a missing or unusable file without calling the server", () => {
    render(<DocumentUpload collections={[OPEN]} />);
    press("Upload");
    expect(screen.getByRole("alert").textContent).toContain("Choose a file");
    choose("tool.exe");
    press("Upload");
    expect(screen.getByRole("alert").textContent).toContain("cannot be added");
    expect(uploadDocument).not.toHaveBeenCalled();
  });

  it("keeps the reason of a refused file, and offers no retry that cannot work", async () => {
    uploadDocument.mockResolvedValue({ ok: false, message: "Password-protected PDFs cannot be added.", retry: "none" });
    render(<DocumentUpload collections={[OPEN]} />);
    choose();
    press("Upload");
    await screen.findByText("Password-protected PDFs cannot be added.");
    expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
    expect(readUploadState).not.toHaveBeenCalled();
  });

  it.each([
    ["same", true],
    ["new", false],
  ] as const)("retries '%s' with the key kept: %s", async (retry, kept) => {
    uploadDocument.mockResolvedValueOnce({ ok: false, message: "Not yet.", retry });
    render(<DocumentUpload collections={[OPEN]} />);
    choose();
    press("Upload");
    fireEvent.click(await screen.findByRole("button", { name: /Try again/ }));
    await screen.findByText("Waiting for a reviewer");
    const [first, second] = uploadDocument.mock.calls.map(([input]) => input);
    expect(second!.file).toBe(first!.file);
    expect(second!.idempotencyKey === first!.idempotencyKey).toBe(kept);
  });

  it("says when the collection already holds the file", async () => {
    uploadDocument.mockResolvedValue({ ok: true, uploadId: "u1", alreadyUploaded: true });
    render(<DocumentUpload collections={[OPEN]} />);
    choose();
    press("Upload");
    await screen.findByText(/already in this collection/);
  });

  it.each(["failed", "quarantined"] as const)(
    "does not say the collection holds a %s copy that was not added",
    async (state) => {
      uploadDocument.mockResolvedValue({ ok: true, uploadId: "u1", alreadyUploaded: true });
      readUploadState.mockResolvedValue({ kind: "state", state, label: null });
      render(<DocumentUpload collections={[OPEN]} />);
      choose();
      press("Upload");
      await screen.findByText(/^Not added\./);
      expect(text()).not.toContain("already in this collection");
    },
  );

  it("asks again while the document moves, shows the OCR wait, and stops once it settles", async () => {
    vi.useFakeTimers();
    readUploadState
      .mockResolvedValueOnce({ kind: "state", state: "extracting", label: "Queued for OCR" })
      .mockResolvedValueOnce({ kind: "unknown" })
      .mockResolvedValueOnce({ kind: "state", state: "awaiting_review", label: null });
    render(<DocumentUpload collections={[OPEN]} />);
    choose();
    press("Upload");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(text()).toContain("Queued for OCR");
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(text()).toContain("Queued for OCR");
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(text()).toContain("Waiting for a reviewer");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(readUploadState).toHaveBeenCalledTimes(3);
  });

  it("stops asking after ten minutes and offers a check by hand", async () => {
    vi.useFakeTimers();
    readUploadState.mockResolvedValue({ kind: "state", state: "indexing", label: null });
    render(<DocumentUpload collections={[OPEN]} />);
    choose();
    press("Upload");
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(11 * 60_000));
    const asked = readUploadState.mock.calls.length;
    expect(asked).toBeGreaterThan(100);
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(readUploadState).toHaveBeenCalledTimes(asked);
    press("Check again: synthetic.pdf");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(readUploadState).toHaveBeenCalledTimes(asked + 1);
  });

  it("shows a file name as text", async () => {
    render(<DocumentUpload collections={[OPEN]} />);
    choose("<img src=x onerror=alert(1)>.pdf");
    press("Upload");
    await screen.findByText("<img src=x onerror=alert(1)>.pdf");
    expect(document.querySelector("img")).toBeNull();
  });
});
