import type { ObjectReadResult, ObjectRemoveResult, ObjectStore } from "./object-store";

/**
 * Supabase Storage `ObjectStore` (#38): private bucket, caller's access token only — no service-role.
 *
 * The object key is the server-issued `object_ref` from `begin_upload_session_v1`
 * (`knowledge/<org>/uploads/<uuid>/object`). Storage RLS (migrations) gates insert/select/delete on
 * that path against an open session owned by the caller; delete is for refused captures (#40 item 5).
 */

export const KNOWLEDGE_STORAGE_BUCKET = "knowledge";

/** Sign and delete carry no object bytes; same bound as `tenant-rpc.ts`. */
const DEFAULT_TIMEOUT_MS = 10_000;
/** A read moves up to the upload size limit; same bound as the worker's read (`workers/ocr-pull.ts`). */
const READ_TIMEOUT_MS = 60_000;

export interface SupabaseObjectStoreConfig {
  /** Supabase project URL (same as PostgREST origin). */
  supabaseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  /** Overrides the bound of every call; tests use it. It covers the whole call, body included. */
  timeoutMs?: number;
}

function storageBase(url: string): string {
  return `${url.replace(/\/+$/, "")}/storage/v1`;
}

/**
 * Read a body into memory, but never more than one chunk past `maxBytes`. A reset or the timeout
 * signal rejects the read, and the caller answers it as a Storage outage, which can be retried.
 */
async function readStreamBounded(response: Response, maxBytes: number): Promise<ObjectReadResult> {
  if (response.body === null) return { status: "ok", bytes: new Uint8Array(0) };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => undefined);
      // What had arrived when the read stopped: at least this many bytes.
      return { status: "oversize", sizeBytes: size };
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "ok", bytes };
}

export function createSupabaseObjectStore(config: SupabaseObjectStoreConfig): ObjectStore {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;

  return {
    async readBounded(objectRef: string, maxBytes: number): Promise<ObjectReadResult> {
      const response = await fetchImpl(
        `${storageBase(config.supabaseUrl)}/object/authenticated/${encodeURIComponent(KNOWLEDGE_STORAGE_BUCKET)}/${objectRef
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${config.accessToken}`,
            // Ask for at most maxBytes+1 so an oversize object is detected without buffering it all
            // when the runtime honours Range; Storage may still return the whole object.
            range: `bytes=0-${maxBytes}`,
          },
          signal: AbortSignal.timeout(config.timeoutMs ?? READ_TIMEOUT_MS),
        },
      );

      if (response.status === 404 || response.status === 400) return { status: "missing" };
      if (response.status === 416) {
        // The range starts at byte 0, so it is unsatisfiable only when the object has no bytes.
        // That is an empty object, which capture refuses by name, and not an outage to retry.
        void response.body?.cancel().catch(() => undefined);
        return { status: "ok", bytes: new Uint8Array(0) };
      }
      if (!response.ok) throw new Error("storage_read_failed");

      const contentLengthHeader = response.headers.get("content-length");
      const contentLength =
        contentLengthHeader !== null && contentLengthHeader !== ""
          ? Number.parseInt(contentLengthHeader, 10)
          : null;
      if (contentLength !== null && Number.isFinite(contentLength) && contentLength > maxBytes) {
        void response.body?.cancel().catch(() => undefined);
        return { status: "oversize", sizeBytes: contentLength };
      }

      return readStreamBounded(response, maxBytes);
    },

    async remove(objectRef: string): Promise<ObjectRemoveResult> {
      // Same header policy as readBounded: the caller's Bearer only (#366 status), so the bucket's
      // delete policy decides, never a privileged key.
      const response = await fetchImpl(
        `${storageBase(config.supabaseUrl)}/object/${encodeURIComponent(KNOWLEDGE_STORAGE_BUCKET)}/${objectRef
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${config.accessToken}` },
          signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        },
      );
      if (response.status === 404 || response.status === 400) return { status: "missing" };
      // The message names neither the key nor the token; callers log it as-is.
      if (!response.ok) throw new Error("storage_delete_failed");
      return { status: "removed" };
    },
  };
}

/**
 * Storage answers a sign call with a path relative to `/storage/v1`
 * (`/object/upload/sign/<bucket>/<key>?token=…`), not to the project root. Join it onto the storage
 * base unless it already carries that prefix (some clients echo `/storage/v1/object/...`). An
 * absolute URL is kept only on the project's own origin: any other origin would send the upload
 * token, and the uploaded bytes, somewhere this deployment did not configure. Same rule as the
 * download signer in `workers/object-signing.ts`.
 */
function absoluteSignedUrl(supabaseUrl: string, signed: string): string | null {
  const projectBase = supabaseUrl.replace(/\/+$/, "");
  if (/^https?:\/\//i.test(signed)) {
    try {
      return new URL(signed).origin === new URL(projectBase).origin ? signed : null;
    } catch {
      return null;
    }
  }
  if (signed.startsWith("/storage/v1/")) return `${projectBase}${signed}`;
  return `${storageBase(supabaseUrl)}${signed.startsWith("/") ? "" : "/"}${signed}`;
}

/**
 * Mint a signed upload URL for the server-issued object key (#38). Uses the caller's token;
 * Storage RLS must allow insert on that path for the open session.
 */
export async function createSignedUploadUrl(input: {
  supabaseUrl: string;
  accessToken: string;
  objectRef: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ uploadUrl: string; token: string } | null> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl(
    `${storageBase(input.supabaseUrl)}/object/upload/sign/${encodeURIComponent(KNOWLEDGE_STORAGE_BUCKET)}/${input.objectRef
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    },
  );
  if (!response.ok) return null;
  const body = (await response.json()) as { url?: unknown; token?: unknown };
  if (typeof body.url !== "string" || body.url.length === 0) return null;
  const absolute = absoluteSignedUrl(input.supabaseUrl, body.url);
  if (absolute === null) return null;
  return {
    uploadUrl: absolute,
    token: typeof body.token === "string" ? body.token : "",
  };
}
