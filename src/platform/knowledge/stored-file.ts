import { z } from "zod";

import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { KNOWLEDGE_STORAGE_BUCKET } from "./object-store-supabase";
import { DOCX_MEDIA, XLSX_MEDIA } from "./object-validator";

/**
 * Passes one stored file from Storage to a browser, for a cited source (ADR-0014) and for a document
 * that waits for review (ADR-0028). The caller has just asked the database, which returned the row.
 *
 * - Storage gets the reader's own access token and decides again. No URL is created and no privileged
 *   key is used.
 * - The object key stays on the server: it is in no result, header, error or log.
 * - Headers come from the stored media type and fixed text, never from Storage's response. A route that
 *   sends them needs its own entry in `next.config.ts`, or the general policy there removes the sandbox.
 */

export interface StoredFileDeps {
  fetchImpl?: FetchImpl;
  /** The client's request signal: an abort releases the upstream body. */
  signal?: AbortSignal;
  /**
   * Bounds each wait on Storage: for the response, then for each chunk. Time the reader takes to
   * accept a chunk does not count, so a slow connection does not cut a large file.
   */
  timeoutMs?: number;
}

export type StoredFileFailureReason = "storage" | "timeout" | "aborted";

export type StoredFileResult =
  | { kind: "stream"; body: ReadableStream<Uint8Array>; headers: Readonly<Record<string, string>> }
  | { kind: "failed"; reason: StoredFileFailureReason };

const DEFAULT_TIMEOUT_MS = 10_000;

/** The only types a browser may render, always sandboxed. HTML and SVG must never be added. */
const INLINE_MEDIA: ReadonlySet<string> = new Set(["application/pdf", "image/png", "image/jpeg"]);

/** Fixed extensions for the types capture accepts, so that a saved file opens. Never source text. */
const EXTENSION: ReadonlyMap<string, string> = new Map([
  ["application/pdf", ".pdf"],
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/tiff", ".tiff"],
  ["image/heic", ".heic"],
  [DOCX_MEDIA, ".docx"],
  [XLSX_MEDIA, ".xlsx"],
]);

export function storedFileHeaders(mediaType: string): Readonly<Record<string, string>> {
  const inline = INLINE_MEDIA.has(mediaType);
  return {
    "content-type": inline ? mediaType : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="source${EXTENSION.get(mediaType) ?? ""}"`,
    ...(inline ? { "content-security-policy": "sandbox" } : {}),
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  };
}

/** What the database returns for one file: at most one row. */
export const StoredFileRows = z
  .array(
    z.object({
      // A dot segment would be resolved by the URL parser and leave the bucket.
      o_object_ref: z.string().refine((key) => key.split("/").every((part) => !["", ".", ".."].includes(part))),
      o_media_type: z.string().nullable(),
    }),
  )
  .max(1);

function failed(reason: StoredFileFailureReason): StoredFileResult {
  return { kind: "failed", reason };
}

/** `objectRef` must come from `StoredFileRows`. */
export function openStoredFile(
  file: { postgrestBaseUrl: string; objectRef: string; mediaType: string },
  accessToken: string | null,
  deps: StoredFileDeps,
): Promise<StoredFileResult> {
  const storageBase = file.postgrestBaseUrl.replace(/\/rest\/v1$/, "/storage/v1");
  const key = file.objectRef.split("/").map(encodeURIComponent).join("/");
  return streamObject(`${storageBase}/object/authenticated/${KNOWLEDGE_STORAGE_BUCKET}/${key}`, accessToken, deps, file.mediaType);
}

/** `readBounded` in `object-store-supabase.ts` holds the whole object in memory; this one passes it on. */
async function streamObject(
  url: string,
  accessToken: string | null,
  deps: StoredFileDeps,
  mediaType: string,
): Promise<StoredFileResult> {
  if (deps.signal?.aborted) return failed("aborted");
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const upstream = new AbortController();
  const signal = deps.signal === undefined ? upstream.signal : AbortSignal.any([upstream.signal, deps.signal]);

  async function waitOnStorage<T>(step: () => Promise<T>): Promise<T> {
    const timer = setTimeout(() => upstream.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      return await step();
    } finally {
      clearTimeout(timer);
    }
  }

  let response: Response;
  try {
    response = await waitOnStorage(() =>
      // `manual`: a redirect is a failure here, not somewhere to send the reader's token.
      fetchImpl(url, { headers: { authorization: `Bearer ${accessToken}` }, redirect: "manual", signal }),
    );
  } catch {
    if (deps.signal?.aborted) return failed("aborted");
    return failed(upstream.signal.aborted ? "timeout" : "storage");
  }
  // Storage may still refuse after the row was returned (access lost in between, or no object). Its
  // body can name the key, so it is dropped unread.
  if (response.status !== 200 || response.body === null) {
    upstream.abort();
    return failed("storage");
  }

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await waitOnStorage(() => reader.read());
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch {
          // The transport's own error stops here. The stream still errors, so a cut file is not taken for a whole one.
          throw new Error("stored_file_stream_failed");
        }
      },
      async cancel() {
        upstream.abort();
        await reader.cancel().catch(() => undefined);
      },
    },
    // Read ahead of nothing: Storage is asked only when the client wants more.
    { highWaterMark: 0 },
  );
  return { kind: "stream", body, headers: storedFileHeaders(mediaType) };
}
