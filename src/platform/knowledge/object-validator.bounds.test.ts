import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import { ascii, concatBytes, deflateZlib, misreadStoredZlib, oneBitCodeZlib, oneBitHeaderDeflateBlocks, sha256Hex } from "./fixtures";
import { MAX_DECOMPRESSED_BYTES, MAX_UPLOAD_BYTES, verifyCapturedObject } from "./object-validator";
import * as pdfFormat from "./pdf-format";

// Every text layer the metering decodes and every inflate it runs go through the real decoders;
// these tests read the calls to check what they held, which a Worker's 128 MB must fit.
const decoded = vi.hoisted(() => ({
  calls: [] as { held: number; consumed: number; input: number }[],
  inflates: [] as { held: number; size: number; workLimit: number; inStep: boolean }[],
}));
vi.mock("./pdf-format", async (importOriginal) => {
  const actual = await importOriginal<typeof pdfFormat>();
  return {
    ...actual,
    decodeTextLayer: vi.fn((...args: Parameters<typeof actual.decodeTextLayer>) => {
      const result = actual.decodeTextLayer(...args);
      decoded.calls.push({ held: result.data.buffer.byteLength, consumed: result.consumed, input: args[0].length });
      return result;
    }),
    inflateLenient: vi.fn((...args: Parameters<typeof actual.inflateLenient>) => {
      const result = actual.inflateLenient(...args);
      // What it held of its own: nothing where its output is a part of the output it was given.
      const same = args[4] as Uint8Array | undefined;
      decoded.inflates.push({
        held: result.data.buffer === same?.buffer ? 0 : result.data.buffer.byteLength,
        size: result.data.length,
        workLimit: args[3] ?? Number.POSITIVE_INFINITY,
        inStep: same !== undefined,
      });
      return result;
    }),
  };
});

const MiB = 1024 * 1024;

describe("verifyCapturedObject's metering backstop, what it holds", () => {
  const verify = async (bytes: Uint8Array) =>
    verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes) });
  const filled = (chain: string, unit: readonly number[]): Uint8Array => {
    const head = ascii(`%PDF-1.7\n1 0 obj\n<< /Filter ${chain} >>\nstream\n`);
    const tail = ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
    const body = new Uint8Array(MAX_UPLOAD_BYTES - head.length - tail.length);
    for (let k = 0; k < body.length; k += 1) body[k] = unit[k % unit.length] as number;
    return concatBytes([head, body, tail]);
  };

  it.each([
    ["[/RL /RL /AHx /Fl]", [0x81, 0x81]],
    ["[/RL /AHx /Fl]", [0x81, 0x20]],
    ["[/RL /RL /RL /AHx /Fl]", [0x81, 0x81]],
    ["[/A85 /A85 /Fl]", [0x7a]],
    ["[/AHx /AHx /AHx /Fl]", [0x32, 0x30]],
  ])("decodes no prefix the work left cannot pay for, on 20 MiB under %s", async (chain, unit) => {
    // A layer's prefix grows four times a round; a round whose prefix is past the work left is refused
    // before it runs, and a layer holds no more than its prefix and a run. Unbounded, a round held 65
    // MB, and a layer that grew by doubling 33 MB, on top of the file and what earlier rounds left.
    decoded.calls.length = 0;
    const result = await verify(filled(chain, unit));
    expect(result.ok || result.reason === "scan_truncated", `${chain}: ${result.reason}`).toBe(true);
    const held = decoded.calls.map((call) => call.held);
    expect(Math.max(...held)).toBeLessThanOrEqual(16 * MiB + 132);
    expect(held.reduce((sum, size) => sum + size, 0)).toBeLessThan(MAX_DECOMPRESSED_BYTES + MAX_UPLOAD_BYTES);
  });

  it.each([
    ["[/AHx /Fl]", "789c"],
    ["[/AHx /AHx /Fl]", ""],
    ["[/A85 /RL /Fl]", ""],
  ])("reads no more than the work left, on 20 MiB of data starts a text layer reads to the end under %s", async (chain, lead) => {
    // Each start's layers read on to the file's end (spaces put out nothing); the last read stops a
    // byte past the work cap, where an unbounded one read the whole rest of the file first.
    decoded.calls.length = 0;
    const unit = ascii(`stream\n${lead}${" ".repeat(MiB)}`);
    const parts = [ascii(`%PDF-1.7\n1 0 obj\n<< /Filter ${chain} >>\n`)];
    for (let size = parts[0]!.length; size + unit.length < MAX_UPLOAD_BYTES - 100; size += unit.length) parts.push(unit);
    parts.push(ascii("\nendstream\nendobj\n%%EOF\n"));
    const bytes = concatBytes(parts);
    expect(await verify(bytes)).toMatchObject({ ok: false, reason: "scan_truncated" });
    const consumed = decoded.calls.reduce((sum, call) => sum + call.consumed, 0);
    expect(consumed).toBeLessThanOrEqual(2 * bytes.length + 2 * MAX_DECOMPRESSED_BYTES + MiB + 1); // the work cap
  });

  it.each([
    ["1-bit literals after a stored block", "literals", "decoys"],
    ["1-bit matches after a sync flush", "matches", "random"],
  ] as const)("holds no second output where poppler's inflate at a strict start puts out what zlib's did: %s", async (_label, kind, lead) => {
    // zlib's output, just under the budget, is held as it always was; poppler's ran beside it in a
    // buffer of its own that grew by doubling (32 and 64 MiB at once), only to be found equal.
    decoded.inflates.length = 0;
    const z = oneBitCodeZlib(kind, MAX_DECOMPRESSED_BYTES - 100_000, lead);
    const bytes = concatBytes([
      ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`),
      z,
      ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
    ]);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    expect(Math.max(...decoded.inflates.map((call) => call.size))).toBeGreaterThan(MAX_DECOMPRESSED_BYTES - 200_000);
    expect(decoded.inflates.reduce((sum, call) => sum + call.held, 0)).toBeLessThan(MiB);
  });

  it("charges zlib's inflate at a strict start before poppler's runs on the same bytes, so the two share the work cap", async () => {
    // zlib's inflate of these 200 KB of dynamic headers ran outside the cap; poppler's, beside it at
    // the strict start (an empty stored block leads), was given the whole cap all the same. Read
    // with no /Filter, only poppler's inflate runs: the cap is its own.
    const z = concatBytes([
      Uint8Array.of(0x78, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff),
      oneBitHeaderDeflateBlocks(8 * 600),
      Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01),
    ]);
    const workLeft = async (dict: string): Promise<number> => {
      decoded.inflates.length = 0;
      const bytes = concatBytes([ascii(`%PDF-1.7\n1 0 obj\n${dict}\nstream\n`), z, ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")]);
      expect(await verify(bytes), dict).toMatchObject({ ok: true, outcome: "verified" });
      expect(decoded.inflates, dict).toHaveLength(1);
      return (decoded.inflates[0] as { workLimit: number }).workLimit;
    };
    const strict = await workLeft(`<< /Length ${z.length} /Filter /FlateDecode >>`);
    const plain = await workLeft(`<< /Length ${z.length}               >>`); // the same length
    expect(plain - strict).toBeGreaterThanOrEqual(z.length);
  });

  it("tries a chain after a FlateDecode from poppler's output where it stops early in step with zlib's", async () => {
    // poppler reads the stored block a byte late, copies 255 of its spaces and stops at the empty last
    // block it then finds: the start of zlib's output. A text layer's last part group decodes
    // otherwise at a part's end than in the whole, so the part is a reading of its own.
    decoded.calls.length = 0;
    const z = misreadStoredZlib(Uint8Array.of(0x03, 0x00));
    const zlibOutput = inflateSync(z).length;
    const part = pdfFormat.inflateLenient(z, 2, 1_000_000).data.length;
    expect(part).toBeLessThan(zlibOutput);
    const bytes = concatBytes([
      ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`),
      z,
      ascii("\nendstream\nendobj\n2 0 obj\n<< /T ([/Fl /A85]) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
    ]);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    expect(decoded.calls.map((call) => call.input)).toEqual(expect.arrayContaining([zlibOutput, part]));
  });

  it("holds next to nothing for a walk whose text layer ends at once, on thousands of strict outputs", async () => {
    // `x>`: poppler and pdf.js read the `x` differently, and `>` ends ASCIIHex. A walk of
    // `[/Fl /AHx /RL]` from each of 2,000 outputs, under each reader, held 64 KB however little it read.
    decoded.calls.length = 0;
    const stream = await deflateZlib(ascii(`x>${" ".repeat(16_000)}`));
    const objects = Array.from({ length: 2_000 }, (_, i) =>
      concatBytes([ascii(`${i + 10} 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, ascii("\nendstream\nendobj\n")]),
    );
    const arrays = ascii(`9 0 obj\n<< /T (${"[/Fl /AHx /RL] ".repeat(8)}) >>\nendobj\n`);
    const started = performance.now();
    const result = await verify(concatBytes([ascii("%PDF-1.7\n"), arrays, ...objects, ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n")]));
    expect(performance.now() - started).toBeLessThan(750);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
    const short = decoded.calls.filter((call) => call.consumed <= 2);
    expect(short.length).toBeGreaterThan(2_000);
    expect(Math.max(...short.map((call) => call.held))).toBeLessThanOrEqual(1024);
  });

  it("holds only a part of a chain's last layer, whose size is all that is charged", async () => {
    // `[/Fl /RL]` over 2 MB of runs: RunLength puts out 128 bytes for every two, past the budget. As the
    // last layer it was held whole: a 64 MiB buffer.
    decoded.calls.length = 0;
    const runs = new Uint8Array(2_000_000);
    for (let k = 0; k < runs.length; k += 2) runs.set([0x81, 0x41], k);
    const zlib = await deflateZlib(runs);
    const bytes = concatBytes([
      ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${zlib.length} /Filter [/FlateDecode /RunLengthDecode] >>\nstream\n`),
      zlib,
      ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
    ]);
    expect(await verify(bytes)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(decoded.calls.length).toBeGreaterThan(0);
    expect(Math.max(...decoded.calls.map((call) => call.held))).toBeLessThanOrEqual(64 * 1024);
  });
});
