import { maxDataClass } from "@/contracts/data-class";
import { isIngestibleInM1 } from "@/contracts/provider-route";
import type { PinnedEmbedder } from "@/platform/gateway/embed";

import type { EmbeddingIndexReader, IndexEmbedPort } from "./index-pull";

/**
 * The production embed port of the index stage (T-113; #552): read the organisation's active indexes
 * under the job's lease, choose the one cleared for this version, and embed through the gateway.
 *
 * - **The class is read now, not when the job was queued.** A reviewer may have raised the version since
 *   (T-213), and the text must not go to an index the raised class is not cleared for.
 * - **It never guesses an index.** Two cleared for the class, or one at another generation than the
 *   job's, answer `route_unavailable`: the job waits and nothing is published. Writing lexical-only there would hide a missing vector.
 */
export function createPinnedIndexEmbed(deps: {
  jobApi: EmbeddingIndexReader;
  embedder: PinnedEmbedder;
}): IndexEmbedPort {
  return {
    routeOpen: () => deps.embedder.routeOpen(),
    async embed(input) {
      const read = await deps.jobApi.embeddingIndexesForLease(input.lease);
      if (!read.found) return { outcome: "lease_refused" };

      const dataClass = maxDataClass([input.dataClass, read.dataClass, ...input.chunks.map((c) => c.dataClass)]);
      if (!isIngestibleInM1(dataClass)) return { outcome: "refused", reason: "clearance_refused" };

      const [cleared, ...others] = read.indexes.filter((index) => index.clearedFor.includes(dataClass));
      if (cleared === undefined) {
        // The read answers active indexes only, so none at all means the organisation has no active one.
        const reason = read.indexes.length === 0 ? "index_not_active" : "class_not_cleared_for_index";
        return { outcome: "lexical_only", reason, dataClass };
      }
      if (others.length > 0) return { outcome: "route_unavailable", reason: "index_ambiguous" };
      if (cleared.generation !== input.indexGeneration) {
        return { outcome: "route_unavailable", reason: "index_generation_mismatch" };
      }

      const { id, ...index } = cleared;
      const result = await deps.embedder.embed({
        // The spend is booked to the leased row's organisation and job; the fence tells its leases apart (#703).
        job: { organisationId: input.organisationId, jobId: input.lease.jobId, fence: input.lease.fence },
        index,
        chunks: input.chunks.map(({ chunkId, text }) => ({ chunkId, text, dataClass })),
      });
      switch (result.outcome) {
        case "embedded":
          return { outcome: "embedded", embeddingIndexId: id, vectors: result.vectors, dataClass };
        case "lexical_only":
          return { outcome: "lexical_only", reason: result.reason, dataClass };
        case "refused":
          return {
            outcome: "refused",
            reason: result.reason === "input_too_long" ? "quality_failed" : "clearance_refused",
          };
        case "route_unavailable":
          // `booked` goes with it: a try that cost something counts against the job's attempts (#703 E2).
          return result;
      }
    },
  };
}
