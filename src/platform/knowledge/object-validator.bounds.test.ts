import { constants, deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import { ascii, concatBytes, deflateZlib, misreadStoredZlib, oneBitCodeZlib, oneBitHeaderDeflateBlocks, sha256Hex } from "./fixtures";
import { MAX_DECOMPRESSED_BYTES, MAX_UPLOAD_BYTES, verifyCapturedObject } from "./object-validator";
import * as pdfFormat from "./pdf-format";

// The 19 MB RunLength walk below does bounded real work (its comment gives the times): it takes
// this limit; the cheap case keeps 750 ms.
const HEAVY_TIMING_LIMIT_MS = 3000;

// Every text layer the metering decodes and every inflate it runs go through the real decoders;
// these tests read the calls to check what they held, which a Worker's 128 MB must fit.
const decoded = vi.hoisted(() => ({
  calls: [] as { held: number; consumed: number; input: number }[],
  inflates: [] as { held: number; size: number; workLimit: number; inStep: boolean }[],
  stricts: [] as { size: number; end: string; work: number; workLimit: number }[],
  /** The work cap the candidate scan was given, shared with the metering after it. */
  work: null as pdfFormat.WorkCounter | null,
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
    candidateChains: vi.fn((...args: Parameters<typeof actual.candidateChains>) => {
      decoded.work = args[1] ?? null;
      return actual.candidateChains(...args);
    }),
    inflateStrict: vi.fn((...args: Parameters<typeof actual.inflateStrict>) => {
      const result = actual.inflateStrict(...args);
      decoded.stricts.push({ size: result.data.length, end: result.end, work: result.work, workLimit: args[2] ?? Number.POSITIVE_INFINITY });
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
  ] as const)("holds one output at a strict start where poppler's reading cannot part from zlib's: %s", async (_label, kind, lead) => {
    // zlib's output, just under the budget, is held as it always was. poppler's inflate ran beside it
    // (a stored block may have been there), in step; zlib's own reading now says where poppler's
    // could part from it, and here it cannot, so that inflate does not run at all.
    decoded.inflates.length = 0;
    decoded.stricts.length = 0;
    const z = oneBitCodeZlib(kind, MAX_DECOMPRESSED_BYTES - 100_000, lead);
    const bytes = concatBytes([
      ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`),
      z,
      ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
    ]);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    expect(decoded.stricts).toEqual([expect.objectContaining({ end: "ok" })]);
    expect(decoded.stricts[0]?.size).toBeGreaterThan(MAX_DECOMPRESSED_BYTES - 200_000);
    expect(decoded.inflates).toHaveLength(0);
  });

  it("counts zlib's inflate at a strict start as work under the one cap, from the cap the candidate scan left", async () => {
    // zlib's inflate there ran outside the cap: 20 MB of these headers took it 300 ms (and of 8-bit
    // tables, 1.25 s) before any work counted. It is the cap's now, as poppler's is.
    decoded.stricts.length = 0;
    const z = concatBytes([Uint8Array.of(0x78, 0x01), oneBitHeaderDeflateBlocks(8 * 600), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]);
    const bytes = concatBytes([ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")]);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    const work = decoded.work as pdfFormat.WorkCounter;
    // The cap: twice the file and one and a half times the budget, and 1 MiB of slack.
    expect(work.limit).toBe(2 * bytes.length + 1.5 * MAX_DECOMPRESSED_BYTES + MiB);
    const strict = decoded.stricts[0] as { work: number; workLimit: number };
    expect(strict.work).toBe(4_762_824); // pinned: about 992 a block, the header, the last block and the Adler-32
    expect(strict.workLimit).toBeLessThan(work.limit);
    expect(work.spent).toBeGreaterThan(strict.work);
    // Past the cap it is refused, as poppler's inflate is: 20 MiB of them.
    decoded.stricts.length = 0;
    const big = concatBytes([Uint8Array.of(0x78, 0x01), oneBitHeaderDeflateBlocks(8 * 57_000), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]);
    const file = concatBytes([ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${big.length} /Filter /FlateDecode >>\nstream\n`), big, ascii("\nendstream\nendobj\n%%EOF\n")]);
    expect(await verify(file)).toMatchObject({ ok: false, reason: "scan_truncated" });
    expect(decoded.stricts).toEqual([expect.objectContaining({ end: "work" })]);
    expect((decoded.work as pdfFormat.WorkCounter).spent).toBeLessThan((decoded.work as pdfFormat.WorkCounter).limit + 64 * 1024);
  }, 20_000);

  it("charges each try of a candidate chain and each text-layer decode a call's weight, so many tries that read nothing reach the cap", async () => {
    // 16 arrays of eight filters, and 4,095 data starts whose `\0~>` both readers decode (ASCII85's
    // NUL), so each try is about 14 calls that read next to nothing: 250 ms of them were no work.
    const L = ["/A85", "/RL", "/AHx"];
    const chains = Array.from({ length: 16 }, (_, c) => `[/A85 ${Array.from({ length: 6 }, (_, k) => L[Math.floor(c / 3 ** k) % 3]).join(" ")} /Fl]`);
    const bytes = concatBytes([
      ascii(`%PDF-1.7\n2 0 obj\n<< /X ${chains.join(" ")} >>\nendobj\n`),
      ascii("stream\n\x00~>\n".repeat(4_095)),
      ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n"),
    ]);
    decoded.calls.length = 0;
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    const work = decoded.work as pdfFormat.WorkCounter;
    expect(decoded.calls.length).toBeGreaterThan(800_000);
    expect(work.spent).toBeGreaterThanOrEqual(100 * decoded.calls.length);
    expect(work.spent).toBeGreaterThan(0.9 * work.limit);
  }, 20_000);

  it("counts a small file's work exactly: the scan, a strict start, data starts, tries and inflates", async () => {
    // Pinned: a weight changed here (`TRY_WORK`, `START_WORK`, `INFLATE_CALL_WORK`, `LAYER_CALL_WORK`,
    // the scan's, `READER_PARSE_WORK` and `DICTIONARY_TEXT_WORK`) is a decision on what a unit costs,
    // not an accident. The two dictionaries, 38 and 34 bytes to their `>>` and 39 and 35 to their
    // keyword, cost 3 x 72 + 2 x 74 = 364 of it.
    const z = new Uint8Array(deflateSync(ascii("BT /F1 12 Tf (hello) Tj ET\n".repeat(40))));
    const bytes = concatBytes([
      ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`),
      z,
      ascii("\nendstream\nendobj\n2 0 obj\n<< /X [/AHx /Fl] /Y [/Fl /A85] >>\nstream\n789c>\nendstream\nendobj\n"),
      ascii("stream\nx\x9c\x03\x00\nendstream\n%%EOF\n"),
    ]);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    expect((decoded.work as pdfFormat.WorkCounter).spent).toBe(10_203);
  });

  it("charges a stream dictionary's reader parse and its text, a byte each, before they run", async () => {
    // A reader parse of a stream's dictionary, and the text read of it, ran outside the cap at 8 to 23
    // ns a byte: a 20 MB one after a `(stream)` string was free (the strict reading ends at the string).
    const spent = async (pad: number) => {
      const bytes = ascii(`%PDF-1.7\n1 0 obj\n<< /X (stream) /Pad (${"x".repeat(pad)}) >>\nstream\nabc\nendstream\nendobj\n%%EOF\n`);
      expect(await verify(bytes)).toMatchObject({ ok: true });
      return (decoded.work as pdfFormat.WorkCounter).spent;
    };
    const base = await spent(0);
    expect(await spent(1000)).toBe(base + (pdfFormat.READER_PARSE_WORK + pdfFormat.DICTIONARY_TEXT_WORK) * 1000);
  });

  it("cuts a stream dictionary's reader parse where the work left ends, and refuses the file", async () => {
    // With no budget the cap is twice the file and a MiB: 20 MB of dictionary to parse at 3 a byte is past it.
    const pad = "x".repeat(20_000_000);
    const bytes = ascii(`%PDF-1.7\n1 0 obj\n<< /X (stream) /Pad (${pad}) >>\nstream\nabc\nendstream\nendobj\n%%EOF\n`);
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 0 },
    });
    expect(result).toMatchObject({ ok: false, reason: "scan_truncated" });
    const work = decoded.work as pdfFormat.WorkCounter;
    expect(work.limit).toBe(2 * bytes.length + MiB);
    expect(work.spent).toBe(work.limit + 1);
  });

  it.each([
    ["[/", "[/"],
    ["[0", "[0"],
    ["[/A/", "[/A/"],
    ["obj /Foo", "\nobj /Foo"],
  ])("charges the candidate scan against the cap, on 20 MiB of %s", async (_label, unit) => {
    // Each array walked and each name object read cost 40 to 80 ns, and none of it was work: 20 MB of
    // `[/` took 600 ms past the cap.
    const head = ascii("%PDF-1.7\n");
    const tail = ascii("\n%%EOF\n");
    const body = new Uint8Array(MAX_UPLOAD_BYTES - head.length - tail.length);
    const pattern = ascii(unit);
    for (let k = 0; k < body.length; k += 1) body[k] = pattern[k % pattern.length] as number;
    const result = await verify(concatBytes([head, body, tail]));
    const work = decoded.work as pdfFormat.WorkCounter;
    const units = body.length / pattern.length;
    expect(work.spent).toBeGreaterThan(Math.min(work.limit, 20 * units));
    if (work.spent > work.limit) expect(result).toMatchObject({ ok: false, reason: "scan_truncated" });
    else expect(result).toMatchObject({ ok: true });
  });

  it.each([
    ["one stream", 1, 0],
    ["two streams", 2, 0],
    ["one stream, a sync flush every 4 KB (52 MB out)", 1, 4096],
  ] as const)("verifies large ordinary Flate text, 18 MB in and 60 MB out, with room under the cap: %s", async (_label, count, flush) => {
    // Default zlib (level 6), words of text: zlib's inflate and poppler's beside it (a stored block may
    // have been there) and zlib's own weight, with each table charged an entry a unit, passed the cap.
    let state = 1234;
    const next = (): number => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const words = ["BT", "ET", "Tj", "Td", "/F1", "12", "0", "1", "re", "f", "q", "Q", "cm"];
    const base: number[] = [];
    while (base.length < 4_000_000) {
      const word = next() < 0.25 ? (words[Math.floor(next() * words.length)] as string) : Array.from({ length: 1 + Math.floor(next() * 8) }, () => "ABC"[Math.floor(next() * 3)]).join("");
      for (const ch of `${word} `) base.push(ch.charCodeAt(0));
    }
    /** `size` bytes of the text, repeated, a letter changed every 997 bytes so that matches stay short. */
    const text = (size: number): Uint8Array => {
      const out = new Uint8Array(size);
      for (let at = 0; at < size; at += base.length) out.set(base.slice(0, Math.min(base.length, size - at)), at);
      for (let at = 0; at < size; at += 997) out[at] = 0x41 + Math.floor(next() * 3);
      return out;
    };
    const adler32 = (bytes: Uint8Array): number => {
      let a = 1;
      let b = 0;
      for (let at = 0; at < bytes.length; at += 5552) {
        for (let k = at, end = Math.min(at + 5552, bytes.length); k < end; k += 1) {
          a += bytes[k] as number;
          b += a;
        }
        a %= 65521;
        b %= 65521;
      }
      return b * 65536 + a;
    };
    const size = Math.floor((flush ? 52_000_000 : 60_000_000) / count);
    const parts: Uint8Array[] = [ascii("%PDF-1.7\n")];
    for (let k = 0; k < count; k += 1) {
      const raw = text(size);
      let z: Uint8Array;
      if (flush) {
        // Each 4 KB its own deflate stream's blocks, ended by a sync flush: an empty stored block.
        const blocks: Uint8Array[] = [Uint8Array.of(0x78, 0x9c)];
        for (let at = 0; at < raw.length; at += flush) blocks.push(new Uint8Array(deflateRawSync(raw.subarray(at, at + flush), { level: 9, finishFlush: at + flush < raw.length ? constants.Z_SYNC_FLUSH : constants.Z_FINISH })));
        const adler = adler32(raw);
        blocks.push(Uint8Array.of(adler >>> 24, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff));
        z = concatBytes(blocks);
      } else z = new Uint8Array(deflateSync(raw));
      parts.push(ascii(`${k + 1} 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, ascii("\nendstream\nendobj\n"));
    }
    parts.push(ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n"));
    const bytes = concatBytes(parts);
    expect(bytes.length).toBeGreaterThan(17_000_000);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    const work = decoded.work as pdfFormat.WorkCounter;
    expect(work.spent).toBeLessThan(0.9 * work.limit);
  }, 30_000);

  it("refuses Flate of tiny blocks a code table each, which zlib writes at memLevel 1 (the known false positive)", async () => {
    // Huffman-only at memLevel 1: a block, and its tables, every 128 symbols. zlib inflates 20 MB of
    // it in about 370 ms; capture's inflate counts its work, which passes the cap (about 1.6 ns a
    // unit, so about 250 ms of it), and refuses it rather than take 600 ms past zlib. Pinned so that
    // a change here is a decision, not an accident.
    let state = 7;
    const raw = Uint8Array.from({ length: 30_000_000 }, () => 0x61 + ((state = (state * 1103515245 + 12345) >>> 0) >>> 16) % 20);
    const z = new Uint8Array(deflateSync(raw, { memLevel: 1, strategy: constants.Z_HUFFMAN_ONLY }));
    const bytes = concatBytes([ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")]);
    expect(bytes.length).toBeLessThan(MAX_UPLOAD_BYTES);
    expect(await verify(bytes)).toMatchObject({ ok: false, reason: "scan_truncated" });
  }, 20_000);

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

  /**
   * `size` bytes of PDF: one object of `[/RL /Fl ...]` arrays, and a stream with no /Filter of RunLength
   * data: a literal zlib header, a literal empty last block, then 2-byte runs (`FF 00`) to the end.
   */
  const runLengthChains = (size: number): Uint8Array => {
    const tails = ["", "/Fl", "/RL", "/A85", "/AHx", "/Fl /Fl", "/Fl /RL", "/RL /Fl"];
    const head = concatBytes([
      ascii(`%PDF-1.4\n1 0 obj\n<< ${tails.map((tail, k) => `/K${k} [/RL /Fl ${tail}]`).join(" ")} >>\nendobj\n2 0 obj\n<< /Length 0 >>\nstream\n`),
      Uint8Array.of(0x01, 0x78, 0x9c, 0x01, 0x03, 0x00),
    ]);
    const tail = ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
    const runs = new Uint8Array(size - head.length - tail.length);
    for (let k = 0; k < runs.length; k += 2) runs[k] = 0xff;
    return concatBytes([head, runs, tail]);
  };

  it("charges 2-byte RunLength runs behind [/RL /Fl ...] chains a unit a byte read, pinned, to the cap at 20 MiB", async () => {
    // Seven chains (`[/RL /Fl]` drops a last ASCIIHex) each walk the whole layer: a unit for each byte
    // it reads and nothing for what it puts out (as much again, which a FlateDecode stops at once).
    // Pinned so that a weight changed here is a decision; what a unit of it costs is the next test's.
    decoded.calls.length = 0;
    const bytes = runLengthChains(MAX_UPLOAD_BYTES);
    expect(await verify(bytes)).toMatchObject({ ok: false, reason: "scan_truncated" });
    const work = decoded.work as pdfFormat.WorkCounter;
    expect(work.limit).toBe(2 * bytes.length + 1.5 * MAX_DECOMPRESSED_BYTES + MiB);
    expect(work.spent).toBe(work.limit + 1);
    const walked = decoded.calls.filter((call) => call.consumed > MiB);
    expect(walked).toHaveLength(7);
    // The cap but the scan, the calls and the stream's dictionary (16 bytes parsed, 17 read: 82); the 7th cut there.
    expect(walked.reduce((sum, call) => sum + call.consumed, 0)).toBe(143_639_932);
  });

  it("walks 19 MB of 2-byte RunLength runs behind eight [/RL /Fl ...] arrays under the time limit", async () => {
    // A `fill` a run cost 6 to 7 ns a unit of work there, about 830 to 925 ms in all (base: 57 ms);
    // written byte by byte, 1.4 to 1.9 ns, about 255 to 265 ms alone, best of two, and 340 in a loaded
    // full run, where 750 ms is too close to tell the two apart: the heavy limit. The `fill`, and a
    // buffer grown 64 KiB at a time (1.7 to 1.8 s), are caught by decodeTextLayer's call counts in
    // pdf-format.test.ts ("writes RunLength's literals and short runs byte by byte").
    const bytes = runLengthChains(19_000_000);
    const times: number[] = [];
    for (let run = 0; run < 2; run += 1) {
      const started = performance.now();
      expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
      times.push(performance.now() - started);
    }
    expect(Math.min(...times)).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect((decoded.work as pdfFormat.WorkCounter).spent).toBeGreaterThan(7 * 18_900_000);
  }, 20_000);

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
