import type { ObjectReadResult, ObjectRemoveResult, ObjectStore } from "./object-store";

/**
 * Supabase Storage `ObjectStore` (#38): private bucket, caller's access token only — no service-role.
 *
 * The object key is the server-issued `object_ref` from `begin_upload_session_v1`
 * (`knowledge/<org>/uploads/<uuid>/object`). Storage RLS (migrations) gates insert/select/delete on
 * that path against an open session owned by the caller; delete is for refused captures (#40 item 5).
 */

export const KNOWLEDGE_STORAGE_BUCKET = "knowledge";

export interface SupabaseObjectStoreConfig {
  /** Supabase project URL (same as PostgREST origin). */
  supabaseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}

function storageBase(url: string): string {
  return `${url.replace(/\/+$/, "")}/storage/v1`;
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
        },
      );

      if (response.status === 404 || response.status === 400) return { status: "missing" };
      if (!response.ok) throw new Error("storage_read_failed");

      const contentLengthHeader = response.headers.get("content-length");
      const contentLength =
        contentLengthHeader !== null && contentLengthHeader !== ""
          ? Number.parseInt(contentLengthHeader, 10)
          : null;
      if (contentLength !== null && Number.isFinite(contentLength) && contentLength > maxBytes) {
        return { status: "oversize", sizeBytes: contentLength };
      }

      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        return { status: "oversize", sizeBytes: buffer.byteLength };
      }
      return { status: "ok", bytes: buffer };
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
