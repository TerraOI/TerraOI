import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DOCX_MEDIA, MAX_UPLOAD_BYTES, XLSX_MEDIA } from "@/platform/knowledge/object-validator";

import { checkFile, MAX_FILE_BYTES, mediaTypeOf, readUploadState, uploadDocument, type UploadStep } from "./document-upload-client";

const UPLOAD = "93000000-0000-4000-8000-000000000001";
const COLLECTION = "51000000-0000-4000-8000-000000000001";
const SIGNED = "https://storage.example.test/storage/v1/object/upload/sign/knowledge/k?token=synthetic";
const fetchMock = vi.fn();

const file = (name = "synthetic.pdf", content = "%PDF-1.7 synthetic") => new File([content], name);
const json = (status: number, body: unknown) => Response.json(body, { status });
const refusal = (status: number, code: string, message = `server says ${code}`) => json(status, { error: { code, message } });
const session = (over: Record<string, unknown> = {}) =>
  json(201, { uploadId: UPLOAD, objectRef: "knowledge/k", uploadUrl: SIGNED, state: "awaiting_upload", ...over });
const received = (alreadyUploaded = false) => json(200, { sourceId: "s", sourceVersionId: "v", state: "received", alreadyUploaded });

function send(over: Partial<Parameters<typeof uploadDocument>[0]> = {}) {
  const steps: UploadStep[] = [];
  const input = { file: file(), collectionId: COLLECTION, idempotencyKey: "synthetic-key-0001", ...over };
  return { steps, done: uploadDocument(input, (step) => steps.push(step)) };
}

beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("checkFile", () => {
  it("uses the server's size limit and media types", () => {
    expect(MAX_FILE_BYTES).toBe(MAX_UPLOAD_BYTES);
    expect(mediaTypeOf("a.docx")).toBe(DOCX_MEDIA);
    expect(mediaTypeOf("a.XLSX")).toBe(XLSX_MEDIA);
  });

  it("accepts an ordinary document", () => expect(checkFile(file())).toBeNull());

  it.each([
    ["an empty file", file("a.pdf", ""), "empty"],
    ["a type nothing reads", file("a.exe"), "cannot be added"],
    ["a name with no extension", file("pdf"), "cannot be added"],
    ["a name over the limit", file(`${"a".repeat(200)}.pdf`), "name is too long"],
    ["a file over 20 MB", Object.defineProperty(file(), "size", { value: MAX_FILE_BYTES + 1 }), "20 MB"],
  ])("refuses %s before anything is sent", (_name, bad, words) => expect(checkFile(bad)).toContain(words));
});

describe("uploadDocument", () => {
  it("opens a session, sends the bytes to the signed address, and completes with their checksum", async () => {
    fetchMock.mockResolvedValueOnce(session()).mockResolvedValueOnce(new Response()).mockResolvedValueOnce(received());
    const { steps, done } = send();
    expect(await done).toEqual({ ok: true, uploadId: UPLOAD, alreadyUploaded: false });
    expect(steps).toEqual(["checking", "sending", "confirming"]);

    const [open, put, complete] = fetchMock.mock.calls;
    expect(open![0]).toBe("/api/knowledge/uploads");
    expect(JSON.parse(open![1].body)).toEqual({
      collectionId: COLLECTION,
      filename: "synthetic.pdf",
      idempotencyKey: "synthetic-key-0001",
    });
    expect(put![0]).toBe(SIGNED);
    expect(put![1]).toMatchObject({ method: "PUT", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(put![1].headers).toEqual({ "content-type": "application/pdf" });
    expect(complete![0]).toBe(`/api/knowledge/uploads/${UPLOAD}/complete`);
    expect(JSON.parse(complete![1].body)).toEqual({
      sha256: createHash("sha256").update("%PDF-1.7 synthetic").digest("hex"),
    });
  });

  it("does not send the bytes again when the session is already complete", async () => {
    fetchMock.mockResolvedValueOnce(session({ state: "completed", uploadUrl: undefined })).mockResolvedValueOnce(received(true));
    expect(await send().done).toEqual({ ok: true, uploadId: UPLOAD, alreadyUploaded: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("asks the server what arrived when Storage refuses a second copy, so a retry can finish", async () => {
    fetchMock.mockResolvedValueOnce(session()).mockResolvedValueOnce(new Response(null, { status: 409 })).mockResolvedValueOnce(received());
    expect((await send().done).ok).toBe(true);
  });

  it("says the file did not arrive, and may be tried again as the same upload", async () => {
    fetchMock
      .mockResolvedValueOnce(session())
      .mockRejectedValueOnce(new TypeError("network"))
      .mockResolvedValueOnce(refusal(409, "object_missing"));
    expect(await send().done).toMatchObject({ ok: false, retry: "same" });
  });

  it.each([
    [422, "encrypted_pdf", "none"],
    [415, "unsupported_type", "none"],
    [403, "not_publishable", "none"],
    [410, "session_expired", "new"],
    [409, "session_closed", "new"],
    [422, "hash_mismatch", "new"],
    [503, "storage_unavailable", "same"],
    [429, "quota_exceeded", "same"],
    [401, "unauthorized", "same"],
  ])("%i %s keeps the server's reason and offers retry: %s", async (status, code, retry) => {
    fetchMock
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(refusal(status, code));
    expect(await send().done).toEqual({ ok: false, message: `server says ${code}`, retry });
  });

  it("sends no bytes when the session is refused", async () => {
    fetchMock.mockResolvedValueOnce(refusal(403, "not_publishable"));
    expect(await send().done).toMatchObject({ ok: false, retry: "none" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers an outage or an unreadable reply with its own words", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
    expect(await send().done).toMatchObject({ ok: false, retry: "same", message: expect.stringContaining("unavailable") });
    fetchMock.mockRejectedValueOnce(new TypeError("network"));
    expect(await send().done).toMatchObject({ ok: false, retry: "same" });
  });
});

describe("readUploadState", () => {
  it("reads the state and the OCR label", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { uploadId: UPLOAD, state: "extracting", label: "Queued for OCR" }));
    expect(await readUploadState(UPLOAD)).toEqual({ kind: "state", state: "extracting", label: "Queued for OCR" });
  });

  it("tells a withheld upload from an outage", async () => {
    fetchMock.mockResolvedValueOnce(refusal(404, "session_not_found"));
    expect(await readUploadState(UPLOAD)).toEqual({ kind: "gone" });
    fetchMock.mockResolvedValueOnce(refusal(503, "storage_unavailable"));
    expect(await readUploadState(UPLOAD)).toEqual({ kind: "unknown" });
    fetchMock.mockResolvedValueOnce(json(200, { state: "a state this page does not know" }));
    expect(await readUploadState(UPLOAD)).toEqual({ kind: "unknown" });
  });
});
