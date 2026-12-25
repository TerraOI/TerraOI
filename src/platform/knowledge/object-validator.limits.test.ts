import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { ascii, concatBytes, sha256Hex } from "./fixtures";
import { MAX_STREAMS_INSPECTED, MAX_UPLOAD_BYTES, verifyCapturedObject } from "./object-validator";
import { MAX_OBJECTS_SCANNED, scanObjects } from "./pdf-format";
import { extractPdfTextLayer } from "./pdf-text-extract";

// Capture's two structural limits (#678): objects, the reader's own 20,000, and streams, 4,096,
// counted apart. Past either the file is refused with `scan_truncated`, never passed half-checked.

// As in object-validator.test.ts: the limit every case on a 19 to 20 MB file takes there.
const HEAVY_TIMING_LIMIT_MS = 3000;
const BUDGET = 2_000_000;

const verify = async (bytes: Uint8Array, limits?: { maxDecompressedBytes?: number }) =>
  verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes), ...(limits ? { limits } : {}) });

const streamObject = (number: number, dict: string, data: Uint8Array): Uint8Array =>
  concatBytes([ascii(`${number} 0 obj\n<< /Length ${data.length}${dict} >>\nstream\n`), data, ascii("\nendstream\nendobj\n")]);
const flate = (number: number, text: string): Uint8Array => streamObject(number, " /Filter /FlateDecode", new Uint8Array(deflateSync(ascii(text))));
const show = (text: string): string => `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;

/** Objects in `twoPages`, two of them compressed streams. */
const PAGE_OBJECTS = 7;
/** Two pages with a compressed content stream each, the second after `between`. */
const twoPages = (...between: Uint8Array[]): Uint8Array =>
  concatBytes([
    ascii("%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>\nendobj\n"),
    ascii("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"),
    ...[4, 5].map((n) => ascii(`${n} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /Contents ${n + 2} 0 R >>\nendobj\n`)),
    flate(6, show("First page.")),
    ...between,
    flate(7, show("Second page.")),
    ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n"),
  ]);
const small = (count: number, body = (i: number): string => `<< /S /Span /P ${i} 0 R >>`): Uint8Array =>
  ascii(Array.from({ length: count }, (_, i) => `${100 + i} 0 obj\n${body(i)}\nendobj\n`).join(""));

describe("verifyCapturedObject's object and stream limits", () => {
  it("captures a file of 4,200 small objects and two streams, and both pages are read", async () => {
    const bytes = twoPages(small(4_200));
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified", notes: [] });
    const read = await extractPdfTextLayer(bytes);
    expect(read).toMatchObject({ outcome: "extracted" });
    expect(read.pages.map((page) => page.text)).toEqual(["First page.", "Second page."]);
  });

  it("takes 20,000 objects, the reader's own limit, and refuses 20,001, as the reader does", async () => {
    expect(MAX_OBJECTS_SCANNED).toBe(20_000);
    const most = twoPages(small(MAX_OBJECTS_SCANNED - PAGE_OBJECTS));
    expect(scanObjects(most, 1e9).spans).toHaveLength(20_000);
    expect(await verify(most)).toMatchObject({ ok: true, outcome: "verified" });
    expect(await extractPdfTextLayer(most)).toMatchObject({ outcome: "extracted" });
    const more = twoPages(small(MAX_OBJECTS_SCANNED - PAGE_OBJECTS + 1));
    expect(await verify(more)).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
    expect(await extractPdfTextLayer(more)).toMatchObject({ outcome: "parse_failed", notes: ["scan_truncated"] });
  });

  it.each([
    ["compressed streams", (n: number) => flate(n, "x")],
    ["streams with no filter", (n: number) => streamObject(n, "", ascii("x"))],
    ["compressed streams with a title saying Upstream, one each", (n: number) => streamObject(n, " /T (Upstream) /Filter /FlateDecode", new Uint8Array(deflateSync(ascii("x"))))],
  ])("takes 4,096 %s, and refuses 4,097", async (_label, stream) => {
    expect(MAX_STREAMS_INSPECTED).toBe(4_096);
    const streams = (count: number) => twoPages(...Array.from({ length: count - 2 }, (_, i) => stream(100 + i)));
    expect(await verify(streams(4_096))).toMatchObject({ ok: true, outcome: "verified" });
    expect(await verify(streams(4_097))).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
  });

  it("counts the streams only the reading by the first stream bytes has too: 4,097 are refused", async () => {
    // `(Upstream)` is text to a reader, and object 9 one stream of plain data; by its first `stream`
    // bytes it ends at the `endstream` in its title, and its data is objects, each with a stream.
    const z = String.fromCharCode(...deflateSync(ascii("x")));
    const hidden = (count: number): Uint8Array => {
      const data = Array.from({ length: count }, (_, i) => `${100 + i} 0 obj\n<< /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream\nendobj\n`).join("");
      return twoPages(ascii("8 0 obj\n<< /T (Upstream) >>\nendobj\n"), ascii(`9 0 obj\n<< /T (endstream) /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`));
    };
    expect(await verify(hidden(4_000))).toMatchObject({ ok: true });
    expect(await verify(hidden(4_097))).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
  });

  it("catches a decompression bomb after object 4,096", async () => {
    const bomb = streamObject(90_000, " /Filter /FlateDecode", new Uint8Array(deflateSync(new Uint8Array(4 * BUDGET))));
    const bytes = twoPages(small(4_200), bomb);
    expect(await verify(bytes, { maxDecompressedBytes: BUDGET })).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(await verify(twoPages(small(4_200)), { maxDecompressedBytes: BUDGET })).toMatchObject({ ok: true });
  });

  it("a malformed stream after object 4,096 is still malformed", async () => {
    const bad = streamObject(90_000, " /Filter /FlateDecode", ascii("no zlib stream"));
    expect(await verify(twoPages(small(4_200), bad))).toMatchObject({ outcome: "quarantined", reason: "malformed_pdf" });
  });

  it.each([
    ["dictionaries", (_: number, pad: string) => `<< /S /Span /T (${pad}) >>`],
    ["titles saying Upstream, each read both ways", (_: number, pad: string) => `<< /T (Upstream) /U (${pad}) >>`],
    ["one-byte tokens", (_: number, pad: string) => `<< /T [${pad.replace(/../g, "1 ")}] >>`],
  ])("stays under the time limit on 20 MB at the object limit: %s", async (_label, body) => {
    const count = MAX_OBJECTS_SCANNED - PAGE_OBJECTS;
    const pad = "x".repeat(Math.floor(20_000_000 / count) - 60);
    const bytes = twoPages(small(count, (i) => body(i, pad)));
    expect(bytes.length).toBeGreaterThan(19_000_000);
    const started = performance.now();
    const result = await verify(bytes);
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    // Read whole, or refused as unbounded work: never a pass of a part.
    expect(result.reason === null || result.reason === "scan_truncated", String(result.reason)).toBe(true);
  });
});
