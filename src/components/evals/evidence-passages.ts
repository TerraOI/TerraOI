import { z } from "zod";

import { DataClass } from "@/contracts/data-class";

/**
 * What the evidence page and `POST /evals/[caseId]/evidence/passages` say to each other (ADR-0018 slice 4).
 * Both sides parse with these. Every text in an answer comes from a document: show it as text only.
 */

/** The longest phrase `exact_lookup_v1` takes. */
export const MAX_SEARCH_CHARS = 200;
const PG_INT_MAX = 2_147_483_647;

/** One place to open a document at: a passage, a page, or a passage's position. */
export const PassageStart = z.union([
  z.strictObject({ chunkId: z.uuid() }),
  z.strictObject({ page: z.int().min(1).max(PG_INT_MAX) }),
  z.strictObject({ fromIndex: z.int().min(0).max(PG_INT_MAX) }),
]);
export type PassageStart = z.infer<typeof PassageStart>;

export const PassagesRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("search"), words: z.string().trim().min(1).max(MAX_SEARCH_CHARS) }),
  z.strictObject({ action: z.literal("open"), sourceVersionId: z.uuid(), start: PassageStart }),
]);
export type PassagesRequest = z.infer<typeof PassagesRequest>;

const place = { page: z.number().nullable(), section: z.string().nullable(), table: z.string().nullable() };

export const SearchAnswer = z.strictObject({
  hits: z.array(
    z.strictObject({
      sourceVersionId: z.uuid(),
      chunkId: z.uuid(),
      ...place,
      excerpt: z.string(),
      dataClass: DataClass,
      /** The words match the document's file name, so this is only its first passage. */
      byFileName: z.boolean(),
    }),
  ),
  /** The list is full, so there may be more. */
  more: z.boolean(),
  /** False when the expert's service is not known and everything the reviewer may read was searched. */
  narrowed: z.boolean(),
});
export type SearchAnswer = z.infer<typeof SearchAnswer>;

export const PassagesAnswer = z.strictObject({
  fileName: z.string().nullable(),
  versionNumber: z.int(),
  passages: z.array(
    z.strictObject({ chunkId: z.uuid(), chunkIndex: z.int().min(0), ...place, text: z.string().min(1), dataClass: DataClass }),
  ),
  /** Where the next page starts, or null at the end. */
  nextIndex: z.int().min(0).nullable(),
});
export type PassagesAnswer = z.infer<typeof PassagesAnswer>;
