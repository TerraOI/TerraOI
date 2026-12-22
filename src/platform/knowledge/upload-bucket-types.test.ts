import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ascii, buildSyntheticPdf, concatBytes, sha256Hex, syntheticPngBytes, syntheticZipBytes } from "./fixtures";
import { MAX_UPLOAD_BYTES, verifyCapturedObject, type VerifyObjectResult } from "./object-validator";
import { buildStoredZip } from "./ooxml-zip";

// The `knowledge` bucket and the capture validator each hold a list of accepted types (#135, T-212).
// Storage checks the content type the uploader declares, before the validator ever sees the bytes,
// so a type missing from the bucket can never be captured. These tests fail when the lists differ.

const MIGRATIONS = path.resolve(import.meta.dirname, "../../../supabase/migrations");

/** The list in force: the last migration that sets `allowed_mime_types` on the `knowledge` bucket. */
function bucketMimeTypes(): string[] {
  let list: string[] | null = null;
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = readFileSync(path.join(MIGRATIONS, file), "utf8").replace(/--[^\n]*/g, "");
    for (const statement of sql.split(";")) {
      if (!/\bstorage\.buckets\b/.test(statement) || !/\ballowed_mime_types\b/.test(statement)) continue;
      if (!/'knowledge'/.test(statement)) continue;
      const array = /array\s*\[([^\]]*)\]/i.exec(statement);
      if (!array) throw new Error(`${file}: allowed_mime_types is not an array literal this test can read`);
      list = [...(array[1] ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1] as string);
    }
  }
  if (list === null) throw new Error("no migration sets allowed_mime_types on the knowledge bucket");
  return list.sort();
}

async function verify(bytes: Uint8Array): Promise<VerifyObjectResult> {
  return verifyCapturedObject({
    read: { status: "ok", bytes },
    maxBytes: MAX_UPLOAD_BYTES,
    expectedSha256: await sha256Hex(bytes),
  });
}

/** One synthetic object per signature the validator verifies. */
async function acceptedSamples(): Promise<Uint8Array[]> {
  return [
    await buildSyntheticPdf({ pages: [{ lines: ["Synthetic pre-flight note."] }] }),
    buildStoredZip([{ name: "word/document.xml", body: "<w:document/>" }]),
    buildStoredZip([{ name: "xl/workbook.xml", body: "<workbook/>" }]),
    syntheticPngBytes(),
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
    new Uint8Array([0x49, 0x49, 0x2a, 0x00]),
    new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]),
    // A whole 16-byte `ftyp` box: #582 refuses a box longer than the file, or a file under 16 bytes.
    concatBytes([new Uint8Array([0, 0, 0, 16]), ascii("ftypheic"), new Uint8Array(4)]),
  ];
}

describe("knowledge bucket types match what capture accepts (#135)", () => {
  it("the bucket allows exactly the media types the validator verifies", async () => {
    const verified = new Set<string>();
    for (const bytes of await acceptedSamples()) {
      const result = await verify(bytes);
      expect(result.ok, `sample refused: ${result.reason}`).toBe(true);
      verified.add(result.mediaType as string);
    }
    expect(bucketMimeTypes()).toEqual([...verified].sort());
  });

  it("every media type the validator's source names is in the bucket, except the bare ZIP it refuses", async () => {
    // Catches a type added to the validator without a sample above.
    const source = readFileSync(path.join(import.meta.dirname, "object-validator.ts"), "utf8");
    const named = new Set(
      [...source.matchAll(/"((?:application|audio|image|text|video)\/[a-z0-9.+-]+)"/g)].map((match) => match[1] as string),
    );
    expect(named.delete("application/zip")).toBe(true);
    expect([...named].sort()).toEqual(bucketMimeTypes());

    const zip = await verify(syntheticZipBytes());
    expect(zip).toMatchObject({ ok: false, reason: "unsupported_type", mediaType: "application/zip" });
  });
});
