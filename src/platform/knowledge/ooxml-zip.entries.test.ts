import { deflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_UPLOAD_BYTES, verifyCapturedObject } from "./object-validator";
import * as zip from "./ooxml-zip";
import * as pdf from "./pdf-format";

// #653 item 1: an entry that inflates to nothing takes nothing from the byte budget, so the budget
// alone never ends a flood of such entries. The entry count is capped instead, and the refusal is
// shown by counted work (inflate calls), not by a wall clock (#523).

vi.mock("./pdf-format", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pdf-format")>();
  return { ...actual, inflateBounded: vi.fn(actual.inflateBounded), meterInflate: vi.fn(actual.meterInflate) };
});

afterEach(() => {
  vi.mocked(pdf.inflateBounded).mockClear();
  vi.mocked(pdf.meterInflate).mockClear();
});

const LOC_SIG = 0x04034b50;
const CEN_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const BUDGET = 1024 * 1024;
const inflatedInput = () =>
  [...vi.mocked(pdf.inflateBounded).mock.calls, ...vi.mocked(pdf.meterInflate).mock.calls].reduce((n, call) => n + call[0].byteLength, 0);
const inflateCalls = () => vi.mocked(pdf.inflateBounded).mock.calls.length + vi.mocked(pdf.meterInflate).mock.calls.length;

/** `count` central-directory records that all point at one local entry, by default an empty deflate stream. */
function floodZip(count: number, stream: Uint8Array = new Uint8Array(deflateRawSync(new Uint8Array(0)))): Uint8Array {
  const name = new TextEncoder().encode("p");
  const local = new Uint8Array(30 + name.length + stream.length);
  const lview = new DataView(local.buffer);
  lview.setUint32(0, LOC_SIG, true);
  lview.setUint16(8, 8, true);
  lview.setUint16(26, name.length, true);
  local.set(name, 30);
  local.set(stream, 30 + name.length);

  const record = new Uint8Array(46 + name.length);
  const cview = new DataView(record.buffer);
  cview.setUint32(0, CEN_SIG, true);
  cview.setUint16(10, 8, true);
  cview.setUint32(20, stream.length, true);
  cview.setUint32(24, 0, true);
  cview.setUint16(28, name.length, true);
  cview.setUint32(42, 0, true);
  record.set(name, 46);

  const out = new Uint8Array(local.length + record.length * count + 22);
  out.set(local, 0);
  for (let i = 0; i < count; i++) out.set(record, local.length + record.length * i);
  const eview = new DataView(out.buffer, local.length + record.length * count);
  eview.setUint32(0, EOCD_SIG, true);
  eview.setUint16(8, count, true);
  eview.setUint16(10, count, true);
  eview.setUint32(12, record.length * count, true);
  eview.setUint32(16, local.length, true);
  return out;
}

describe("the ZIP entry cap", () => {
  it("is far above a real DOCX or XLSX and below what a ZIP can declare", () => {
    expect(zip.MAX_ZIP_ENTRIES).toBeGreaterThanOrEqual(1000);
    expect(zip.MAX_ZIP_ENTRIES).toBeLessThan(65_535);
  });

  it("reads a package of exactly the cap, every entry inflated once", async () => {
    const read = await zip.scanZipEntries(floodZip(zip.MAX_ZIP_ENTRIES), BUDGET, () => false);
    expect(read.ok && read.names.length).toBe(zip.MAX_ZIP_ENTRIES);
    expect(inflateCalls()).toBe(zip.MAX_ZIP_ENTRIES);
  });

  it.each([
    ["one entry over the cap", () => zip.MAX_ZIP_ENTRIES + 1],
    ["the most a ZIP can declare", () => 65_535],
  ])("refuses %s as a bomb before inflating any entry", async (_label, count) => {
    const bytes = floodZip(count());
    expect(await zip.scanZipEntries(bytes, BUDGET, () => false)).toEqual({ ok: false, reason: "bomb" });
    expect(await zip.readZipEntries(bytes, BUDGET)).toEqual({ ok: false, reason: "bomb" });
    expect(inflateCalls()).toBe(0);
  });

  it("refuses on the declared count alone, before reading a single directory record", async () => {
    // A directory that is not there would be `malformed` at the first record; `bomb` shows the count
    // was refused first.
    const bytes = new Uint8Array(22);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, EOCD_SIG, true);
    view.setUint16(10, zip.MAX_ZIP_ENTRIES + 1, true);
    expect(await zip.scanZipEntries(bytes, BUDGET, () => false)).toEqual({ ok: false, reason: "bomb" });
  });

  it("is quarantined at capture as a decompression bomb", async () => {
    const bytes = floodZip(zip.MAX_ZIP_ENTRIES + 1);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""),
    });
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(inflateCalls()).toBe(0);
  });

  it("reads the compressed bytes of a package no more than once in all, however its records overlap", async () => {
    // A large raw-deflate stream that inflates to nothing: 20,000 empty stored blocks, then a final
    // one. Under the entry cap, 1,000 records pointing at it would feed it to inflate 1,000 times,
    // and its empty output never touches the byte budget.
    const empty = [0x00, 0x00, 0x00, 0xff, 0xff];
    const stream = new Uint8Array(empty.length * 20_001);
    for (let i = 0; i < 20_001; i++) stream.set(empty, i * empty.length);
    stream[stream.length - empty.length] = 0x01;
    const bytes = floodZip(1_000, stream);
    expect(await zip.scanZipEntries(bytes, BUDGET, () => false)).toEqual({ ok: false, reason: "bomb" });
    expect(await zip.readZipEntries(bytes, BUDGET)).toEqual({ ok: false, reason: "bomb" });
    // Two scans, each feeding inflate no more than the file holds.
    expect(inflatedInput()).toBeLessThanOrEqual(2 * bytes.length);
  });
});
