import { expect, it, vi } from "vitest";

import { IngestionJobPayload } from "@/contracts/ingestion-job";
import { buildDeflatedZip } from "@/platform/knowledge/fixtures";
import * as zip from "@/platform/knowledge/ooxml-zip";

import { createCloudExtractor } from "./cloud-extractor";

// #614, ADR-0026: the extraction Worker reads an office package twice, once to name its type and once
// to extract it. Neither reading may hold an image, and the first holds one small part only.

vi.mock("@/platform/knowledge/ooxml-zip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/knowledge/ooxml-zip")>();
  return { ...actual, readZipEntries: vi.fn(actual.readZipEntries), scanZipEntries: vi.fn(actual.scanZipEntries) };
});

it("holds no image of an office file (#614), while it names the type or while it extracts", async () => {
  const text = (s: string) => new TextEncoder().encode(s);
  const bytes = await buildDeflatedZip([
    { name: "[Content_Types].xml", data: text("<Types/>") },
    { name: "word/media/image1.png", data: new Uint8Array(1024 * 1024) },
    { name: "word/document.xml", data: text("<w:document><w:p><w:r><w:t>Rotor torque is 12 Nm.</w:t></w:r></w:p></w:document>") },
  ]);
  const payload = IngestionJobPayload.parse({
    jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    organisationId: "11111111-1111-4111-8111-111111111111",
    sourceVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    stage: "extract",
    executor: "cloud_worker",
    dataClass: "internal",
    parserGeneration: "p1",
    indexGeneration: 1,
    attempt: 1,
    issuedAt: "2026-11-21T20:00:00.000Z",
  });
  expect(await createCloudExtractor().extract({ payload, bytes })).toMatchObject({ outcome: "extracted" });

  const held = async (spy: typeof zip.readZipEntries | typeof zip.scanZipEntries): Promise<string[][]> =>
    Promise.all(
      vi.mocked(spy).mock.results.map(async (call) => {
        const read = await call.value;
        return read.ok ? read.entries.map((entry: zip.ZipEntry) => entry.name) : [];
      }),
    );
  expect(await held(zip.scanZipEntries)).toEqual([["[Content_Types].xml"]]);
  expect(await held(zip.readZipEntries)).toEqual([["[Content_Types].xml", "word/document.xml"]]);
});
