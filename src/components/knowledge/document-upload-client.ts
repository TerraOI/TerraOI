/**
 * The browser half of an upload (T-205; plan §7.2 step 1, F09, F10): open a session, send the bytes to
 * the address the server signed, then ask the server to verify and capture them. Every rule here is a
 * courtesy that saves the member a wasted transfer; the server checks the file and the permission again.
 */

/** Copies of the server's limit and accepted types, kept out of its parser bundle; the test ties them. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
export const ACCEPT = Object.keys(MEDIA_TYPES).map((extension) => `.${extension}`).join(",");

export type UploadStep = "checking" | "sending" | "confirming";

/** `same`: try this upload again. `new`: only a fresh upload can work. `none`: this file will not be accepted. */
export type Retry = "same" | "new" | "none";
export type UploadResult =
  | { ok: true; uploadId: string; alreadyUploaded: boolean }
  | { ok: false; message: string; retry: Retry };

const UNAVAILABLE = "Uploads are unavailable right now. Please try again.";

/** By extension: browsers leave `File.type` empty for types the computer has no program for. */
export function mediaTypeOf(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  return dot < 1 ? undefined : MEDIA_TYPES[name.slice(dot + 1).toLowerCase()];
}

/** Why the file cannot be sent, or `null`. */
export function checkFile(file: File): string | null {
  if (mediaTypeOf(file.name) === undefined) return "That file type cannot be added. Choose a PDF, Word (.docx) or Excel (.xlsx) file.";
  if (file.name.length > MAX_NAME_LENGTH) return "The file name is too long. Shorten it to 200 characters or fewer.";
  if (file.size === 0) return "The file is empty.";
  if (file.size > MAX_FILE_BYTES) return "The file is larger than 20 MB.";
  return null;
}

const RETRY_BY_CODE: Record<string, Retry> = {
  object_missing: "same",
  storage_unavailable: "same",
  internal_error: "same",
  quota_exceeded: "same",
  unauthorized: "same",
  index_generation_missing: "same",
  session_not_found: "new",
  session_expired: "new",
  session_closed: "new",
  idempotency_key_reused: "new",
  hash_mismatch: "new",
};

async function failure(response: Response): Promise<UploadResult> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null;
  const { code, message } = body?.error ?? {};
  // The routes answer with fixed employee-safe sentences; anything else did not come from them.
  if (typeof code !== "string" || typeof message !== "string") return { ok: false, message: UNAVAILABLE, retry: "same" };
  return { ok: false, message, retry: RETRY_BY_CODE[code] ?? "none" };
}

function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadDocument(
  input: { file: File; collectionId: string; idempotencyKey: string },
  onStep: (step: UploadStep) => void,
): Promise<UploadResult> {
  const { file, collectionId, idempotencyKey } = input;
  try {
    onStep("checking");
    const bytes = await file.arrayBuffer();
    const sha256 = await sha256Hex(bytes);

    const opened = await post("/api/knowledge/uploads", { collectionId, filename: file.name, idempotencyKey });
    if (!opened.ok) return await failure(opened);
    const session = (await opened.json()) as { uploadId?: unknown; uploadUrl?: unknown };
    if (typeof session.uploadId !== "string") return { ok: false, message: UNAVAILABLE, retry: "same" };

    // No address means an earlier try already finished; completing again returns its answer.
    if (typeof session.uploadUrl === "string") {
      onStep("sending");
      // The address carries its own grant, so no cookie or referrer goes to Storage. A failure is not
      // read here: Storage also refuses a second copy of bytes that did arrive, and the next call knows.
      await fetch(session.uploadUrl, {
        method: "PUT",
        headers: { "content-type": mediaTypeOf(file.name) ?? "application/octet-stream" },
        body: bytes,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }).catch(() => undefined);
    }

    onStep("confirming");
    const completed = await post(`/api/knowledge/uploads/${encodeURIComponent(session.uploadId)}/complete`, { sha256 });
    if (!completed.ok) return await failure(completed);
    const captured = (await completed.json()) as { alreadyUploaded?: unknown };
    return { ok: true, uploadId: session.uploadId, alreadyUploaded: captured.alreadyUploaded === true };
  } catch {
    return { ok: false, message: UNAVAILABLE, retry: "same" };
  }
}

/** The states `GET /api/knowledge/uploads/:id` can answer. `working` ones are still moving. */
export const UPLOAD_STATES = {
  received: { working: true, text: "Processing" },
  validating: { working: true, text: "Processing" },
  extracting: { working: true, text: "Reading the text" },
  indexing: { working: true, text: "Preparing for search" },
  awaiting_review: { working: false, text: "Waiting for a reviewer" },
  published: { working: false, text: "Published" },
  superseded: { working: false, text: "Replaced by a newer version" },
  quarantined: { working: false, text: "Not added. The file was set aside by a safety check." },
  failed: { working: false, text: "Not added. The text could not be read, or a reviewer rejected it." },
} as const;
export type UploadState = keyof typeof UPLOAD_STATES;

export type UploadStateRead =
  | { kind: "state"; state: UploadState; label: string | null }
  /** The server no longer shows this upload to this member. */
  | { kind: "gone" }
  /** The question got no usable answer; ask again. */
  | { kind: "unknown" };

export async function readUploadState(uploadId: string): Promise<UploadStateRead> {
  try {
    const response = await fetch(`/api/knowledge/uploads/${encodeURIComponent(uploadId)}`, { cache: "no-store" });
    if (response.status === 404) return { kind: "gone" };
    if (!response.ok) return { kind: "unknown" };
    const body = (await response.json()) as { state?: unknown; label?: unknown };
    if (typeof body.state !== "string" || !Object.hasOwn(UPLOAD_STATES, body.state)) return { kind: "unknown" };
    return {
      kind: "state",
      state: body.state as UploadState,
      label: typeof body.label === "string" ? body.label : null,
    };
  } catch {
    return { kind: "unknown" };
  }
}
