import { inflateBounded, meterInflate } from "./pdf-format";

/**
 * Minimal ZIP reader for OOXML packages (DOCX/XLSX). Supports stored (0) and deflate (8) entries
 * only. Never evaluates macros or follows external links — entries are bytes, nothing more
 * (AGENTS.md §4.8). Used by T-212 extractors; capture already metered the whole object size.
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function u16(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}
function u32(bytes: Uint8Array, at: number): number {
  return (
    (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0
  );
}

function findEocd(bytes: Uint8Array): number {
  // EOCD is at the end; comment length ≤ 65535, so scan back that far.
  const min = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (u32(bytes, i) === EOCD_SIG) return i;
  }
  return -1;
}

type ZipFailure = { ok: false; reason: "malformed" | "bomb" };

/**
 * Most bytes the XML and relationship parts of one package may inflate to (owner decision on #614,
 * ADR-0026). They are the only parts extraction holds, in a 128 MB isolate; every other part is
 * counted against the total budget and dropped.
 */
export const MAX_OFFICE_TEXT_BYTES = 16 * 1024 * 1024;

/** Whether a part counts towards `MAX_OFFICE_TEXT_BYTES`, by its name: capture and extraction both ask this. */
export function isOfficeTextPart(name: string): boolean {
  return /\.(?:xml|rels)$/i.test(name);
}

/**
 * Most entries a package may declare. A real DOCX or XLSX has tens to a few hundred parts; a large
 * one with many images or sheets (`MAX_SHEETS` is 256) stays in the low thousands. The byte budget
 * cannot end a flood of entries that each inflate to nothing, so the count is refused up front, as
 * a `bomb`, before any directory record is read (#653).
 */
export const MAX_ZIP_ENTRIES = 5_000;

/**
 * List and inflate every central-directory entry. Caps total decompressed volume with `budgetBytes`
 * so a ZIP bomb cannot explode past the capture meter. An extractor passes `isOfficeTextPart` as
 * `keep`, so it holds no other part; `names` still lists them all. A package with more text than
 * `MAX_OFFICE_TEXT_BYTES` is refused whole, as capture refuses it: its entries would be incomplete.
 */
export async function readZipEntries(
  bytes: Uint8Array,
  budgetBytes: number,
  keep: (name: string) => boolean = () => true,
): Promise<{ ok: true; names: string[]; entries: ZipEntry[] } | ZipFailure | { ok: false; reason: "text_too_large" }> {
  const read = await scanZipEntries(bytes, budgetBytes, keep);
  if (!read.ok) return read;
  if (read.textTooLarge) return { ok: false, reason: "text_too_large" };
  return { ok: true, names: read.names, entries: read.entries };
}

/**
 * `readZipEntries` that keeps the bytes of the entries `keep` names only (capture's media-type
 * sniff, which reads names and `[Content_Types].xml`). Every entry is still read and inflated and
 * counted against the same shared budget, in the same order, so every refusal (`bomb`,
 * `malformed`) is exactly `readZipEntries`'; an entry not kept is metered and dropped chunk by
 * chunk. `names` lists every entry read, in order, as `readZipEntries` would return them.
 *
 * `textTooLarge` is set when the XML and relationship parts, kept or not, inflate to more than
 * `MAX_OFFICE_TEXT_BYTES`. It is not a failure here: a package that is also a bomb is refused as one,
 * and capture first decides whether it is an office file at all. A part that passes the limit is not
 * kept, nor is any text part after it, whatever `keep` says.
 */
export async function scanZipEntries(
  bytes: Uint8Array,
  budgetBytes: number,
  keep: (name: string) => boolean,
): Promise<{ ok: true; names: string[]; entries: ZipEntry[]; textTooLarge?: true } | ZipFailure> {
  const eocd = findEocd(bytes);
  if (eocd < 0) return { ok: false, reason: "malformed" };
  const entryCount = u16(bytes, eocd + 10);
  if (entryCount > MAX_ZIP_ENTRIES) return { ok: false, reason: "bomb" };
  let cenOffset = u32(bytes, eocd + 16);
  let budget = budgetBytes;
  // Compressed bytes handed to a reader, summed over entries. Entries that do not overlap cannot
  // sum past the file, so more means records sharing data: refused before the bytes are read again.
  // The byte budget counts output only, and a large stream can inflate to nothing (#653).
  let compressedRead = 0;
  // What the text parts may still inflate to; below zero once they passed the limit.
  let textLeft = MAX_OFFICE_TEXT_BYTES;
  const entries: ZipEntry[] = [];
  const names: string[] = [];

  for (let i = 0; i < entryCount; i++) {
    if (cenOffset + 46 > bytes.length || u32(bytes, cenOffset) !== CEN_SIG) {
      return { ok: false, reason: "malformed" };
    }
    const method = u16(bytes, cenOffset + 10);
    const compSize = u32(bytes, cenOffset + 20);
    const uncompSize = u32(bytes, cenOffset + 24);
    const nameLen = u16(bytes, cenOffset + 28);
    const extraLen = u16(bytes, cenOffset + 30);
    const commentLen = u16(bytes, cenOffset + 32);
    const localHeaderOffset = u32(bytes, cenOffset + 42);
    const nameStart = cenOffset + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) return { ok: false, reason: "malformed" };
    const name = new TextDecoder("utf-8").decode(bytes.subarray(nameStart, nameEnd));
    cenOffset = nameEnd + extraLen + commentLen;

    if (localHeaderOffset + 30 > bytes.length || u32(bytes, localHeaderOffset) !== LOC_SIG) {
      return { ok: false, reason: "malformed" };
    }
    const locNameLen = u16(bytes, localHeaderOffset + 26);
    const locExtraLen = u16(bytes, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + locNameLen + locExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) return { ok: false, reason: "malformed" };
    const compressed = bytes.subarray(dataStart, dataEnd);
    compressedRead += compSize;
    if (compressedRead > bytes.length) return { ok: false, reason: "bomb" };

    const isText = isOfficeTextPart(name);
    const room = isText ? textLeft : Number.POSITIVE_INFINITY;
    const kept = keep(name) && room >= 0;
    let data: Uint8Array | null = null;
    let size: number;
    if (method === 0) {
      if (uncompSize > budget) return { ok: false, reason: "bomb" };
      size = compressed.byteLength;
      if (kept && size <= room) data = compressed.slice();
    } else if (method === 8) {
      // ZIP method 8 is raw DEFLATE (no zlib header). The cap is the smaller of what is left of the
      // shared budget and what the entry declares, so a lying size header is refused, not trusted.
      const cap = Math.min(budget, Math.max(uncompSize, 1));
      if (kept) {
        // The cap is also the size hint: the entry inflates into one buffer of that size, never two.
        // At least 1, so that an empty part is still kept when no room is left.
        const holdCap = Math.min(cap, Math.max(room, 1));
        const inflated = await inflateBounded(compressed, holdCap, "deflate-raw", holdCap);
        if (inflated.ok) data = inflated.data;
        else if (inflated.reason === "corrupt") return { ok: false, reason: "malformed" };
        else if (holdCap === cap) return { ok: false, reason: "bomb" };
      }
      if (data) {
        size = data.byteLength;
      } else {
        // Same cap and same outcomes as the kept path; the output is counted, never held. A kept part
        // that did not fit `room` is counted here too, once a package: no text part is kept after it.
        const metered = await meterInflate(compressed, cap, "deflate-raw");
        if (!metered.ok) return { ok: false, reason: metered.reason === "budget" ? "bomb" : "malformed" };
        size = metered.size;
      }
    } else {
      // Unsupported method (e.g. encrypted) — skip the entry; extractors treat missing parts as failure.
      continue;
    }
    budget -= size;
    if (isText) textLeft -= size;
    if (budget < 0) return { ok: false, reason: "bomb" };
    names.push(name);
    if (data) entries.push({ name, data });
  }
  return { ok: true, names, entries, ...(textLeft < 0 ? { textTooLarge: true as const } : {}) };
}

export function entryText(entries: readonly ZipEntry[], name: string): string | null {
  const found = entries.find((e) => e.name === name);
  if (!found) return null;
  return new TextDecoder("utf-8").decode(found.data);
}

/** Build a tiny stored-method ZIP for synthetic fixtures (tests only). */
export function buildStoredZip(files: ReadonlyArray<{ name: string; body: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = encoder.encode(file.body);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, LOC_SIG, true);
    view.setUint16(8, 0, true); // method stored
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cview = new DataView(central.buffer);
    cview.setUint32(0, CEN_SIG, true);
    cview.setUint16(10, 0, true);
    cview.setUint32(20, data.length, true);
    cview.setUint32(24, data.length, true);
    cview.setUint16(28, nameBytes.length, true);
    cview.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }

  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const eview = new DataView(eocd.buffer);
  eview.setUint32(0, EOCD_SIG, true);
  eview.setUint16(8, files.length, true);
  eview.setUint16(10, files.length, true);
  eview.setUint32(12, centralSize, true);
  eview.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let at = 0;
  for (const local of locals) {
    out.set(local, at);
    at += local.length;
  }
  for (const central of centrals) {
    out.set(central, at);
    at += central.length;
  }
  out.set(eocd, at);
  return out;
}
