import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import {
  StoredFileRows,
  openStoredFile,
  type StoredFileDeps,
  type StoredFileFailureReason,
  type StoredFileResult,
} from "@/platform/knowledge/stored-file";
import { withTenantRpc } from "@/platform/tenancy/tenant-rpc";

import { chatPostgrestBase } from "./postgrest-base";

/**
 * F24 citation open, server half (T-203; #296 ruling, FAQ-0031, ADR-0014). The later
 * `GET /api/evidence/[id]` calls this on every click. The RPC records each granted open in
 * `source_opens` before it returns the key, so a failed record is a failed open (#556).
 *
 * Both requests carry the reader's own access token. The RPC decides; Storage applies the same rule
 * again (`stored-file.ts`).
 *
 * `chunkId` is `ChunkEvidence.chunkId`, which retrieval fills with `knowledge_chunks.id`. No contract
 * says what the route's `[id]` is, so the route owns that mapping and hands over the chunk id.
 */

export interface CitedSourceDeps extends StoredFileDeps {
  supabaseUrl: string | undefined;
  /** The project's publishable key, sent as `apikey` on the tenant RPC (FAQ-0027). */
  publishableKey: string | undefined;
}

/** For the server's own status mapping and logs; it never carries text from a backend. */
export type CitedSourceFailureReason =
  | "tenancy"
  | "backend_failure"
  | "not_configured"
  | "invalid_response"
  | StoredFileFailureReason;

export type CitedSourceResult =
  | Extract<StoredFileResult, { kind: "stream" }>
  /** The reader may read this, and it has no file: show the quote and locators (ADR-0014 Decision 6). */
  | { kind: "no_file" }
  /** Unknown, forged, withheld, revoked or superseded: the same answer for all of them. */
  | { kind: "not_available" }
  | { kind: "failed"; reason: CitedSourceFailureReason };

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
  const rows = StoredFileRows.safeParse(cited.data);
  if (!rows.success) return failed("invalid_response");
  const row = rows.data[0];
  if (row === undefined) return { kind: "not_available" };
  if (row.o_media_type === null) return { kind: "no_file" };

  return openStoredFile({ postgrestBaseUrl, objectRef: row.o_object_ref, mediaType: row.o_media_type }, accessToken, deps);
}
