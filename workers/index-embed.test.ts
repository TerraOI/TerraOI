import { describe, expect, it, vi } from "vitest";

import type { DataClass } from "@/contracts/data-class";
import type { PinnedEmbedder, PinnedEmbedResult } from "@/platform/gateway/embed";
import type { Chunk } from "@/platform/knowledge/chunker";

import { createPinnedIndexEmbed } from "./index-embed";
import type { EmbeddingIndexesOutcome, LeasedEmbeddingIndex } from "./index-pull";

/** T-113 / #552: which pinned index an index job embeds into, and under which class. */

const INDEX: LeasedEmbeddingIndex = {
  id: "55555555-5555-4555-8555-555555555555",
  indexKey: "corpus",
  providerKey: "workers_ai",
  model: "@cf/baai/bge-m3",
  dimensions: 1024,
  metric: "cosine",
  generation: 1,
  status: "active",
  clearedFor: ["public", "internal", "client_confidential"],
};
const LEASE = {
  credential: "synthetic-index-credential-0001",
  jobId: "33333333-3333-4333-8333-333333333333",
  leaseToken: "synthetic-lease",
  fence: 2,
};
const CHUNK = { chunkId: "chunk-1", text: "synthetic", dataClass: "internal", ordinal: 0, headings: [] } as unknown as Chunk;

function run(
  read: EmbeddingIndexesOutcome,
  answer: PinnedEmbedResult = { outcome: "embedded", vectors: new Map([["chunk-1", [1]]]), lexicalOnly: [] },
) {
  const embed = vi.fn<PinnedEmbedder["embed"]>(async () => answer);
  const embeddingIndexesForLease = vi.fn(async () => read);
  const port = createPinnedIndexEmbed({
    jobApi: { embeddingIndexesForLease },
    embedder: { embed, routeOpen: async () => true },
  });
  const result = port.embed({
    lease: LEASE,
    organisationId: "11111111-1111-4111-8111-111111111111",
    indexGeneration: 1,
    dataClass: "internal",
    chunks: [CHUNK],
  });
  return { result, embed, embeddingIndexesForLease };
}
const found = (indexes: LeasedEmbeddingIndex[], dataClass: DataClass = "internal"): EmbeddingIndexesOutcome => ({
  found: true,
  dataClass,
  indexes,
});

describe("createPinnedIndexEmbed", () => {
  it("embeds into the organisation's active index, read under the job's lease", async () => {
    const h = run(found([INDEX]));
    expect(await h.result).toEqual({
      outcome: "embedded",
      embeddingIndexId: INDEX.id,
      vectors: new Map([["chunk-1", [1]]]),
      dataClass: "internal",
    });
    expect(h.embeddingIndexesForLease).toHaveBeenCalledWith(LEASE);
    const pin = Object.fromEntries(Object.entries(INDEX).filter(([key]) => key !== "id"));
    expect(h.embed).toHaveBeenCalledWith({
      // What the spend is booked under (#703): the leased job, and the fence that tells its leases apart.
      job: { organisationId: "11111111-1111-4111-8111-111111111111", jobId: LEASE.jobId, fence: LEASE.fence },
      index: pin,
      chunks: [{ chunkId: "chunk-1", text: "synthetic", dataClass: "internal" }],
    });
  });

  it("uses the version's class now, not the one the job was queued with", async () => {
    const narrow: LeasedEmbeddingIndex = { ...INDEX, clearedFor: ["public", "internal"] };
    const h = run(found([narrow], "client_confidential"));
    expect(await h.result).toEqual({
      outcome: "lexical_only",
      reason: "class_not_cleared_for_index",
      dataClass: "client_confidential",
    });
    expect(h.embed).not.toHaveBeenCalled();
  });

  it("never lowers the class when the job's is the higher one", async () => {
    const h = run(found([INDEX], "public"));
    await h.result;
    expect(h.embed.mock.calls[0]?.[0].chunks[0]?.dataClass).toBe("internal");
  });

  it("refuses a version raised to restricted, whatever the index lists", async () => {
    const h = run(found([{ ...INDEX, clearedFor: ["restricted"] }], "restricted"));
    expect(await h.result).toEqual({ outcome: "refused", reason: "clearance_refused" });
    expect(h.embed).not.toHaveBeenCalled();
  });

  it("writes lexical-only when the organisation has no active index", async () => {
    expect(await run(found([])).result).toEqual({
      outcome: "lexical_only",
      reason: "index_not_active",
      dataClass: "internal",
    });
  });

  it("waits when the cleared index is at another generation than the job", async () => {
    const h = run(found([{ ...INDEX, generation: 2 }]));
    expect(await h.result).toEqual({ outcome: "route_unavailable", reason: "index_generation_mismatch" });
    expect(h.embed).not.toHaveBeenCalled();
  });

  it("does not guess between two indexes cleared for the class", async () => {
    const h = run(found([INDEX, { ...INDEX, id: "56666666-6666-4666-8666-666666666666", indexKey: "second" }]));
    expect(await h.result).toEqual({ outcome: "route_unavailable", reason: "index_ambiguous" });
    expect(h.embed).not.toHaveBeenCalled();
  });

  it("picks the one index cleared for the class when another is not (ADR-0007, E2)", async () => {
    const box: LeasedEmbeddingIndex = { ...INDEX, indexKey: "box", providerKey: "local_box", clearedFor: ["client_confidential"] };
    const h = run(found([box, { ...INDEX, clearedFor: ["public", "internal"] }]));
    expect(await h.result).toMatchObject({ outcome: "embedded", embeddingIndexId: INDEX.id });
  });

  it("reports a lease that no longer reads", async () => {
    const h = run({ found: false });
    expect(await h.result).toEqual({ outcome: "lease_refused" });
    expect(h.embed).not.toHaveBeenCalled();
  });

  it.each<[PinnedEmbedResult, unknown]>([
    [
      { outcome: "lexical_only", reason: "class_not_cleared_for_index", lexicalOnly: ["chunk-1"] },
      { outcome: "lexical_only", reason: "class_not_cleared_for_index", dataClass: "internal" },
    ],
    [{ outcome: "refused", reason: "input_too_long" }, { outcome: "refused", reason: "quality_failed" }],
    [{ outcome: "refused", reason: "class_not_ingestible_in_m1" }, { outcome: "refused", reason: "clearance_refused" }],
    [
      { outcome: "route_unavailable", reason: "server_error", booked: true },
      { outcome: "route_unavailable", reason: "server_error", booked: true },
    ],
    [
      { outcome: "route_unavailable", reason: "rate_limited", booked: false },
      { outcome: "route_unavailable", reason: "rate_limited", booked: false },
    ],
  ])("maps the gateway's %o", async (answer, expected) => {
    expect(await run(found([INDEX]), answer).result).toEqual(expected);
  });
});
