import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { KNOWLEDGE_STORAGE_BUCKET } from "@/platform/knowledge/object-store-supabase";
import { DOCX_MEDIA, XLSX_MEDIA } from "@/platform/knowledge/object-validator";
import { withTenantRpc, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { chatPostgrestBase } from "./postgrest-base";

/**
 * F24 citation open, server half (T-203; #296 ruling, FAQ-0031, ADR-0014). The later
 * `GET /api/evidence/[id]` calls this on every click. The RPC records each granted open in
 * `source_opens` before it returns the key, so a failed record is a failed open (#556).
 *
 * - Both requests carry the reader's own access token. The RPC decides; Storage applies the same rule
 *   again. No URL is created and no privileged key is used.
 * - The object key stays inside this module: it is in no result, header, error or log.
 * - Headers come from the stored media type and fixed text, never from Storage's response.
 *
 * `chunkId` is `ChunkEvidence.chunkId`, which retrieval fills with `knowledge_chunks.id`. No contract
 * says what the route's `[id]` is, so the route owns that mapping and hands over the chunk id.
 */

export interface CitedSourceDeps {
  supabaseUrl: string | undefined;
  /** The project's publishable key, sent as `apikey` on the tenant RPC (FAQ-0027). */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
  /** The client's request signal: an abort releases the upstream body. */
  signal?: AbortSignal;
  /**
   * Bounds each wait on Storage: for the response, then for each chunk. Time the reader takes to
   * accept a chunk does not count, so a slow connection does not cut a large file.
   */
  timeoutMs?: number;
}

/** For the server's own status mapping and logs; it never carries text from a backend. */
export type CitedSourceFailureReason =
  | "tenancy"
  | "backend_failure"
  | "not_configured"
  | "invalid_response"
  | "storage"
  | "timeout"
  | "aborted";

export type CitedSourceResult =
  | { kind: "stream"; body: ReadableStream<Uint8Array>; headers: Readonly<Record<string, string>> }
  /** The reader may read this, and it has no file: show the quote and locators (ADR-0014 Decision 6). */
  | { kind: "no_file" }
  /** Unknown, forged, withheld, revoked or superseded: the same answer for all of them. */
  | { kind: "not_available" }
  | { kind: "failed"; reason: CitedSourceFailureReason };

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

export function citedSourceHeaders(mediaType: string): Readonly<Record<string, string>> {
  const inline = INLINE_MEDIA.has(mediaType);
  return {
    "content-type": inline ? mediaType : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="source${EXTENSION.get(mediaType) ?? ""}"`,
    ...(inline ? { "content-security-policy": "sandbox" } : {}),
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  };
}

const CitedRows = z
  .array(
    z.object({
      // A dot segment would be resolved by the URL parser and leave the bucket.
      o_object_ref: z.string().refine((key) => key.split("/").every((part) => !["", ".", ".."].includes(part))),
      o_media_type: z.string().nullable(),
    }),
  )
  .max(1);

function failed(reason: CitedSourceFailureReason): CitedSourceResult {
  return { kind: "failed", reason };
}

export async function openCitedSource(
  context: TenantContext,
  accessToken: string | null,
  chunkId: string,
  deps: CitedSourceDeps,
): Promise<CitedSourceResult> {
  // The RPC takes a uuid. Anything else names no chunk, and must not read differently from one.
  if (!z.uuid().safeParse(chunkId).success) return { kind: "not_available" };

  const postgrestBaseUrl = chatPostgrestBase({ SUPABASE_URL: deps.supabaseUrl });
  const cited = await withTenantRpc(context, "cite_source_object_v1", { p_chunk_id: chunkId }, accessToken, {
    postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });
  if (!cited.ok) return failed(cited.kind);
  if (postgrestBaseUrl === undefined) return failed("not_configured");
  const rows = CitedRows.safeParse(cited.data);
  if (!rows.success) return failed("invalid_response");
  const row = rows.data[0];
  if (row === undefined) return { kind: "not_available" };
  if (row.o_media_type === null) return { kind: "no_file" };

  const storageBase = postgrestBaseUrl.replace(/\/rest\/v1$/, "/storage/v1");
  const key = row.o_object_ref.split("/").map(encodeURIComponent).join("/");
  return streamObject(`${storageBase}/object/authenticated/${KNOWLEDGE_STORAGE_BUCKET}/${key}`, accessToken, deps, row.o_media_type);
}

/** `readBounded` in `object-store-supabase.ts` holds the whole object in memory; this one passes it on. */
async function streamObject(
  url: string,
  accessToken: string | null,
  deps: CitedSourceDeps,
  mediaType: string,
): Promise<CitedSourceResult> {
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
          throw new Error("cited_source_stream_failed");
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
  return { kind: "stream", body, headers: citedSourceHeaders(mediaType) };
}
