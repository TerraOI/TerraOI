import { describe, expect, it, vi } from "vitest";

import { ascii, concatBytes, deflateZlib, sha256Hex } from "./fixtures";
import { MAX_DECOMPRESSED_BYTES, MAX_UPLOAD_BYTES, verifyCapturedObject } from "./object-validator";
import * as pdfFormat from "./pdf-format";

// Every text layer the metering decodes goes through the real decoder; these tests read the calls to
// check what the decodes held, which a Worker's 128 MB must fit.
const decoded = vi.hoisted(() => ({ calls: [] as { held: number; consumed: number }[] }));
vi.mock("./pdf-format", async (importOriginal) => {
  const actual = await importOriginal<typeof pdfFormat>();
  return {
    ...actual,
    decodeTextLayer: vi.fn((...args: Parameters<typeof actual.decodeTextLayer>) => {
      const result = actual.decodeTextLayer(...args);
      decoded.calls.push({ held: result.data.buffer.byteLength, consumed: result.consumed });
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
    expect(consumed).toBeLessThanOrEqual(2 * bytes.length + MAX_DECOMPRESSED_BYTES + MiB + 1); // the work cap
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
