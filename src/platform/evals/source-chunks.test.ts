import { describe, expect, it } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";
import { SAFE_TENANT_RPC_MESSAGE, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { POSITION_INVALID_MESSAGE, readEvalSourceChunks } from "./source-chunks";

const ORG = "11111111-1111-4111-8111-111111111111";
const TOKEN =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJleHAiOjE4MDAwMDM2MDB9.c2ln";
// Synthetic publishable key for tests only (#366 ruling, FAQ-0027): not JWT-shaped, not a real key.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const VERSION = "71000000-0000-4000-8000-000000000001";

const CTX = createTenantContext({
  organisationId: ORG,
  host: "company1.terraoi.test",
  userId: "00000000-0000-4000-8000-0000000000a2",
  membershipId: "55555555-5555-4555-8555-555555555555",
  membershipStatus: "active",
  roles: ["member"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-11-11T00:00:00.000Z",
});

function transport(status: number, body: unknown) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    sent.push({ url: input, body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown> });
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { sent, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}

const row = (index: number, overrides: Record<string, unknown> = {}) => ({
  o_file_name: "synthetic-manual.pdf",
  o_version_number: 2,
  o_chunk_id: `81000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  o_chunk_index: index,
  o_locator: { page: 3, section: "Pre-flight" },
  o_body_text: `Synthetic passage ${index}.`,
  o_next_index: index + 1,
  o_data_class: "public",
  ...overrides,
});

describe("readEvalSourceChunks", () => {
  it("sends every argument, the tenant from the context only, and maps the rows", async () => {
    const { sent, deps } = transport(200, [row(4), row(5, { o_locator: { table: "Sheet2!B7 under header Payload" } })]);
    const outcome = await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, start: { page: 3 }, limit: 2 }, deps);
    expect(sent[0]?.url).toMatch(/\/rpc\/read_eval_source_chunks_v1$/);
    expect(sent[0]?.body).toEqual({
      p_organisation_id: ORG,
      p_source_version_id: VERSION,
      p_page: 3,
      p_from_index: null,
      p_chunk_id: null,
      p_limit: 2,
    });
    expect(outcome).toEqual({
      ok: true,
      source: {
        fileName: "synthetic-manual.pdf",
        versionNumber: 2,
        chunks: [
          { chunkId: row(4).o_chunk_id, chunkIndex: 4, page: 3, section: "Pre-flight", table: null, text: "Synthetic passage 4.", dataClass: "public" },
          { chunkId: row(5).o_chunk_id, chunkIndex: 5, page: null, section: null, table: "Sheet2!B7 under header Payload", text: "Synthetic passage 5.", dataClass: "public" },
        ],
        nextIndex: 6,
      },
    });
  });

  it("starts at the beginning with 25 chunks by default, and no next index is the end", async () => {
    const { sent, deps } = transport(200, [row(0, { o_file_name: null, o_next_index: null })]);
    const outcome = await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION }, deps);
    expect(sent[0]?.body).toMatchObject({ p_page: null, p_from_index: null, p_chunk_id: null, p_limit: 25 });
    expect(outcome.ok && outcome.source).toMatchObject({ fileName: null, nextIndex: null });
  });

  it("goes on after a page the database cut short, at the chunk it names", async () => {
    const { deps } = transport(200, [row(3), row(4, { o_next_index: 7 })]);
    const outcome = await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION }, deps);
    expect(outcome.ok && outcome.source?.nextIndex).toBe(7);
  });

  it("ends at the last chunk, also when the page is full", async () => {
    const { deps } = transport(200, [row(3), row(4, { o_next_index: null })]);
    const outcome = await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, limit: 2 }, deps);
    expect(outcome.ok && outcome.source).toMatchObject({ nextIndex: null });
  });

  it("opens at a chunk, and fails closed when the answer starts at another one", async () => {
    const start = { chunkId: row(4).o_chunk_id };
    const { sent, deps } = transport(200, [row(4), row(5)]);
    const outcome = await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, start, limit: 2 }, deps);
    expect(sent[0]?.body).toMatchObject({ p_page: null, p_from_index: null, p_chunk_id: start.chunkId });
    expect(outcome.ok && outcome.source?.chunks.map((chunk) => chunk.chunkIndex)).toEqual([4, 5]);

    const other = transport(200, [row(3), row(4)]);
    expect(await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, start, limit: 2 }, other.deps)).toMatchObject({
      ok: false,
      reason: "backend_failure",
    });
  });

  it("gives one answer for no row and for an id that is not one", async () => {
    const { sent, deps } = transport(200, []);
    expect(await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION }, deps)).toEqual({ ok: true, source: null });
    expect(await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: "nope" }, deps)).toEqual({ ok: true, source: null });
    expect(
      await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, start: { chunkId: "nope" } }, deps),
    ).toEqual({ ok: true, source: null });
    expect(sent).toHaveLength(1);
  });

  it.each([
    [{ start: { page: 0 } }],
    [{ start: { page: 1.5 } }],
    [{ start: { page: 2 ** 31 } }],
    [{ start: { fromIndex: -1 } }],
    [{ start: { fromIndex: Number.NaN } }],
    [{ start: { page: 1, fromIndex: 0 } }],
    [{ start: { page: 1, chunkId: row(0).o_chunk_id } }],
    [{ limit: 0 }],
    [{ limit: 26 }],
  ])("refuses %j without sending it", async (input) => {
    const { sent, deps } = transport(200, []);
    expect(await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, ...input }, deps)).toEqual({
      ok: false,
      reason: "position_invalid",
      employeeMessage: POSITION_INVALID_MESSAGE,
    });
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["an unknown column", [row(0, { o_object_ref: "knowledge/x" })]],
    ["no text", [row(0, { o_body_text: null })]],
    ["an unknown class", [row(0, { o_data_class: "secret" })]],
    ["more rows than asked for", [row(0), row(1), row(2)]],
    ["rows out of order", [row(1), row(0)]],
    ["rows of two versions", [row(0), row(1, { o_version_number: 3 })]],
    ["a chunk left out between two rows", [row(0), row(2)]],
    ["an end before the last row", [row(0, { o_next_index: null }), row(1)]],
    ["a next index that does not move on", [row(4, { o_next_index: 4 })]],
    ["no next index at all", [row(0, { o_next_index: undefined })]],
    ["no list", { rows: [] }],
  ])("fails closed on %s", async (_what, body) => {
    const { deps } = transport(200, body);
    expect(await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION, limit: 2 }, deps)).toEqual({
      ok: false,
      reason: "backend_failure",
      employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure,
    });
  });

  it("reports a member who lost access as tenancy", async () => {
    const { deps } = transport(403, { code: "28000", message: "internal detail" });
    expect(await readEvalSourceChunks(CTX, TOKEN, { sourceVersionId: VERSION }, deps)).toEqual({
      ok: false,
      reason: "tenancy",
      employeeMessage: SAFE_TENANT_RPC_MESSAGE.tenancy,
    });
  });
});
