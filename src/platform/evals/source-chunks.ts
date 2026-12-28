import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import type { TenantContext } from "@/contracts/tenant-context";

import {
  SAFE_TENANT_RPC_MESSAGE,
  withTenantRpc,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

/**
 * Reading a published document to pick a quote from it (`read_eval_source_chunks_v1`, ADR-0018 §1).
 * The text is a document's: show it as text, never as markup or instructions, and do not log it.
 */

export interface EvalSourceChunksDeps {
  postgrestBaseUrl?: string;
  /** The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret key. */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

/**
 * The most the RPC returns at once, and what it asks for when no limit is given. A page can be shorter: it
 * also stops at about 12,000 characters, and a chunk over that comes alone.
 */
export const MAX_SOURCE_CHUNKS = 25;
const PG_INT_MAX = 2_147_483_647;

export interface EvalSourceChunksInput {
  sourceVersionId: string;
  /**
   * One place to start; the beginning when absent. A page opens at the first chunk that starts on it, or on
   * the next page that has one. A chunk id, as a stored locator holds, opens at that chunk.
   */
  start?: { page: number } | { fromIndex: number } | { chunkId: string };
  limit?: number;
}
const Position = z.object({
  page: z.number().int().min(1).max(PG_INT_MAX).nullable(),
  fromIndex: z.number().int().min(0).max(PG_INT_MAX).nullable(),
  limit: z.number().int().min(1).max(MAX_SOURCE_CHUNKS),
});

const Row = z.strictObject({
  o_file_name: z.string().nullable(),
  o_version_number: z.number().int().positive(),
  o_chunk_id: z.uuid(),
  o_chunk_index: z.number().int().nonnegative(),
  o_locator: z.record(z.string(), z.unknown()),
  o_body_text: z.string().min(1),
  o_data_class: DataClass,
  o_next_index: z.number().int().positive().nullable(),
});

export interface EvalSourceChunk {
  chunkId: string;
  chunkIndex: number;
  /** Null when the document gives none. */
  page: number | null;
  section: string | null;
  /** For a workbook, the sheet and cell, such as "Sheet2!B7 under header Payload". Text from the document. */
  table: string | null;
  /** The whole chunk. A quote must be an exact piece of this string. */
  text: string;
  dataClass: DataClass;
}
export interface EvalSourceChunks {
  /** Null when the source was not an uploaded file. */
  fileName: string | null;
  versionNumber: number;
  chunks: ReadonlyArray<EvalSourceChunk>;
  /** Where the next read starts, or null when this one reached the end. A short page is not the end. */
  nextIndex: number | null;
}

export const POSITION_INVALID_MESSAGE = "That page or position is not valid.";
export type EvalSourceChunksOutcome =
  | {
      ok: true;
      /**
       * Null is the one answer for an unknown, unpublished, replaced, revoked or unreadable document, a
       * reader without `evals.review`, a chunk that is unknown or not in this version, and a position past
       * the end. Never say which.
       */
      source: EvalSourceChunks | null;
    }
  | { ok: false; reason: "position_invalid" | TenantRpcFailure["kind"]; employeeMessage: string };

type Failure = Extract<EvalSourceChunksOutcome, { ok: false }>;
const failure = (reason: TenantRpcFailure["kind"]): Failure => ({
  ok: false,
  reason,
  employeeMessage: SAFE_TENANT_RPC_MESSAGE[reason],
});
const positionInvalid = (): Failure => ({
  ok: false,
  reason: "position_invalid",
  employeeMessage: POSITION_INVALID_MESSAGE,
});

export async function readEvalSourceChunks(
  context: TenantContext,
  accessToken: string,
  input: EvalSourceChunksInput,
  deps: EvalSourceChunksDeps,
): Promise<EvalSourceChunksOutcome> {
  const { start } = input;
  // The type allows an object with two of these keys, and the database refuses it.
  if (start !== undefined && Object.keys(start).length !== 1) return positionInvalid();
  const position = Position.safeParse({
    page: start !== undefined && "page" in start ? start.page : null,
    fromIndex: start !== undefined && "fromIndex" in start ? start.fromIndex : null,
    limit: input.limit ?? MAX_SOURCE_CHUNKS,
  });
  if (!position.success) return positionInvalid();
  if (!z.uuid().safeParse(input.sourceVersionId).success) return { ok: true, source: null };
  const chunkId = start !== undefined && "chunkId" in start ? start.chunkId : null;
  if (chunkId !== null && !z.uuid().safeParse(chunkId).success) return { ok: true, source: null };

  const { page, fromIndex, limit } = position.data;
  const outcome = await withTenantRpc(
    context,
    "read_eval_source_chunks_v1",
    {
      p_source_version_id: input.sourceVersionId,
      p_page: page,
      p_from_index: fromIndex,
      p_chunk_id: chunkId,
      p_limit: limit,
    },
    accessToken,
    { postgrestBaseUrl: deps.postgrestBaseUrl, publishableKey: deps.publishableKey, fetchImpl: deps.fetchImpl },
  );
  if (!outcome.ok) return failure(outcome.kind);

  const parsed = z.array(Row).max(limit).safeParse(outcome.data);
  if (!parsed.success) return failure("backend_failure");
  const rows = parsed.data;
  const [first] = rows;
  const last = rows.at(-1);
  if (first === undefined || last === undefined) return { ok: true, source: null };
  // The chunk that was asked for, then one document in reading order with nothing left out: anything else would put a quote beside the wrong text.
  const inOrder = rows.every((row, i) => {
    const previous = rows[i - 1];
    return (
      row.o_version_number === first.o_version_number &&
      row.o_file_name === first.o_file_name &&
      (row.o_next_index === null || row.o_next_index > row.o_chunk_index) &&
      (previous === undefined || row.o_chunk_index === previous.o_next_index)
    );
  });
  const startsAtChunk = chunkId === null || first.o_chunk_id.toLowerCase() === chunkId.toLowerCase();
  if (!inOrder || !startsAtChunk) return failure("backend_failure");

  return {
    ok: true,
    source: {
      fileName: first.o_file_name,
      versionNumber: first.o_version_number,
      chunks: rows.map((row) => ({
        chunkId: row.o_chunk_id,
        chunkIndex: row.o_chunk_index,
        page: typeof row.o_locator.page === "number" ? row.o_locator.page : null,
        section: typeof row.o_locator.section === "string" ? row.o_locator.section : null,
        table: typeof row.o_locator.table === "string" ? row.o_locator.table : null,
        text: row.o_body_text,
        dataClass: row.o_data_class,
      })),
      nextIndex: last.o_next_index,
    },
  };
}
