import { constants, deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { ascii, concatBytes, sha256Hex } from "./fixtures";
import { MAX_UPLOAD_BYTES, verifyCapturedObject } from "./object-validator";
import { inflateStream, inflateStrict, readStream, scanObjects, type PdfStreamData } from "./pdf-format";
import { extractPdfTextLayer } from "./pdf-text-extract";

// The four writer faults capture and the reader both take (#690), their near misses, and a bomb in
// each: capture and the reader must give the same answer on every shape here.

const BUDGET = 1_000_000;
const TEXT = "Small page.";
const bin = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
const bytesOf = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));

/** A one-page file whose content stream, object 4, is written as given; `more` are other objects. */
const pdf = (content: string, more = ""): Uint8Array =>
  bytesOf(
    "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n${more}4 0 obj\n${content}\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
  );
const show = (pad = ""): string => `BT /F1 12 Tf 72 720 Td (${TEXT}) Tj ET${pad}`;
const deflate = (text: string): string => bin(new Uint8Array(deflateSync(ascii(text))));
/** The page's zlib stream, padded until its last bytes (the Adler-32's) are `last`, or no line ending with none given. */
const endingIn = (last: string): string => {
  for (let pad = 0; pad < 400_000; pad += 1) {
    const text = show(`${"\t".repeat(pad % 600)}${" ".repeat(Math.floor(pad / 600))}`);
    const z = deflate(text);
    if (last === "" ? !/[\r\n]$/.test(z) : z.endsWith(last)) return z;
  }
  throw new Error("no padding gave that ending");
};
const PLAIN = endingIn("");

const direct = (length: number): string => `<< /Filter /FlateDecode /Length ${length} >>`;
const INDIRECT = "<< /Filter /FlateDecode /Length 9 0 R >>";
const ABSENT = "<< /Filter /FlateDecode >>";

const verify = async (bytes: Uint8Array, maxDecompressedBytes = BUDGET) =>
  verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes), limits: { maxDecompressedBytes } });
const contentStream = (bytes: Uint8Array): PdfStreamData => {
  const span = scanObjects(bytes, 100).spans.find(({ objectNumber }) => objectNumber === 4);
  const stream = span && readStream(bytes.subarray(0, span.bodyEnd), span);
  if (!stream) throw new Error("no content stream");
  return stream;
};

const EOLS = [["LF", "\n"], ["CR", "\r"], ["CR LF", "\r\n"]] as const;
/** `[what, content]`, each a page whose text is `TEXT`. */
const tolerated: [string, string][] = [
  ...EOLS.flatMap(([name, eol]): [string, string][] => [
    [`a /Length that counts the ${name} before endstream`, `${direct(PLAIN.length + eol.length)}\nstream\n${PLAIN}${eol}endstream`],
    [`a /Length that counts one ${name} and not the next`, `${direct(PLAIN.length + eol.length)}\nstream\n${PLAIN}${eol}\nendstream`],
    [`one ${name} beside the line ending, an indirect /Length`, `${INDIRECT}\nstream\n${PLAIN}${eol}\r\nendstream`],
    [`one space after stream, then ${name}`, `${direct(PLAIN.length)}\nstream ${eol}${PLAIN}\nendstream`],
    [`many spaces after stream, then ${name}, no /Length`, `${ABSENT}\nstream${" ".repeat(100)}${eol}${PLAIN}\nendstream`],
    ...[INDIRECT, ABSENT].map((dict): [string, string] => [
      `endstream straight after data that ends in ${name}, ${dict === ABSENT ? "no" : "an indirect"} /Length`,
      `${dict}\nstream\n${endingIn(eol)}endstream`,
    ]),
    [`data that ends in ${name}, and its line ending`, `${INDIRECT}\nstream\n${endingIn(eol)}\nendstream`],
  ]),
  ["a zlib stream that ends in CR and a /Length that counts the LF after it", `${direct(endingIn("\r").length + 1)}\nstream\n${endingIn("\r")}\nendstream`],
  ["spaces after stream and a line ending too many", `${direct(PLAIN.length + 1)}\nstream  \r\n${PLAIN}\nendstream`],
];

const wrongChecksum = `${PLAIN.slice(0, -1)}${PLAIN.endsWith("x") ? "y" : "x"}`;
const nearMisses: [string, string][] = [
  ...["\n\n", "\r\r", "\n\r", "\r\n\r\n", "\r\n\n"].flatMap((two): [string, string][] => [
    [`a /Length that counts two line endings (${JSON.stringify(two)})`, `${direct(PLAIN.length + two.length)}\nstream\n${PLAIN}${two}endstream`],
    [`two line endings (${JSON.stringify(two)}) beside the one before endstream, no /Length`, `${ABSENT}\nstream\n${PLAIN}${two}${two.endsWith("\r") ? "\r" : "\n"}endstream`],
  ]),
  ...[" ", "\t", "\0", "x", "\n ", " \n", "x\n"].flatMap((tail): [string, string][] => [
    [`other bytes after the data (${JSON.stringify(tail)}), counted by /Length`, `${direct(PLAIN.length + tail.length)}\nstream\n${PLAIN}${tail}\nendstream`],
    [`other bytes after the data (${JSON.stringify(tail)}), no /Length`, `${ABSENT}\nstream\n${PLAIN}${tail}\nendstream`],
  ]),
  ["a wrong checksum", `${direct(PLAIN.length)}\nstream\n${wrongChecksum}\nendstream`],
  ["a wrong checksum and a line ending too many", `${direct(PLAIN.length + 1)}\nstream\n${wrongChecksum}\nendstream`],
  ["a wrong checksum with endstream straight after it", `${INDIRECT}\nstream\n${endingIn("\n").slice(0, -2)}\n\nendstream`],
  ["a checksum cut short by one byte", `${ABSENT}\nstream\n${PLAIN.slice(0, -1)}\nendstream`],
  ["a /Length one short of data that ends in LF", `${direct(endingIn("\n").length - 1)}\nstream\n${endingIn("\n")}endstream`],
  ["a /Length far past the file, endstream straight after data that ends in LF", `${direct(99_999_999)}\nstream\n${endingIn("\n")}endstream`],
  ["a /Length that counts the line ending, and no endstream", `${direct(PLAIN.length + 1)}\nstream\n${PLAIN}\n`],
  ["a tab after stream", `${direct(PLAIN.length)}\nstream\t\n${PLAIN}\nendstream`],
  ["spaces after stream and no line ending", `${direct(PLAIN.length)}\nstream  ${PLAIN}\nendstream`],
  ["a /Length of 0 over data", `${direct(0)}\nstream\n${PLAIN}\nendstream`],
  ["a /Length far past the file and two line endings before endstream", `${direct(99_999_999)}\nstream\n${PLAIN}\n\nendstream`],
  ["an empty stream whose /Length is far past the file", `${direct(99_999_999)}\nstream\nendstream`],
  ["a stream of one line ending, counted by /Length", `${direct(1)}\nstream\n\nendstream`],
  ["a stream of one space", `${ABSENT}\nstream\n \nendstream`],
];

describe("the four writer faults capture and the reader both take (#690)", () => {
  it.each(tolerated)("takes %s: captured, and its text is read", async (_label, content) => {
    const bytes = pdf(content);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified", notes: [] });
    expect(await extractPdfTextLayer(bytes)).toMatchObject({ outcome: "extracted", text: TEXT });
  });

  it("places data after spaces by its /Length in the scan too: endobj in its last bytes does not end the object", async () => {
    // A stored block, so the words are in the file as they are; the /Length is what says they are data.
    const z = bin(new Uint8Array(deflateSync(ascii(show(" endobj")), { level: 0 })));
    const bytes = pdf(`${direct(z.length)}\nstream${" ".repeat(40)}\n${z}\nendstream`);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified" });
    expect(await extractPdfTextLayer(bytes)).toMatchObject({ outcome: "extracted", text: TEXT });
  });

  it.each([
    ["/Length 0", `${direct(0)}\nstream\nendstream`],
    ["/Length 0 and a line ending", `${direct(0)}\nstream\n\nendstream`],
    ["an indirect /Length", `${INDIRECT}\nstream\r\n\r\nendstream`],
    ["no /Length", `${ABSENT}\nstream\nendstream`],
    ["spaces after stream", `${direct(0)}\nstream  \n\nendstream`],
  ])("takes an empty compressed stream, %s, as empty output: the page beside it is read", async (_label, empty) => {
    // Alone, the page is blank; beside a stream with text, only the text comes out.
    expect(await verify(pdf(empty))).toMatchObject({ ok: true, outcome: "verified" });
    expect(await extractPdfTextLayer(pdf(empty))).toMatchObject({ outcome: "no_text_layer", notes: ["no_text_layer"] });
    const both = bytesOf(bin(pdf(empty, `5 0 obj\n${direct(PLAIN.length)}\nstream\n${PLAIN}\nendstream\nendobj\n`)).replace("/Contents 4 0 R", "/Contents [4 0 R 5 0 R]"));
    expect(await verify(both)).toMatchObject({ ok: true, outcome: "verified" });
    expect(await extractPdfTextLayer(both)).toMatchObject({ outcome: "extracted", text: TEXT });
  });

  it.each(nearMisses)("still refuses %s, in capture and in the reader", async (_label, content) => {
    const bytes = pdf(content);
    expect(await verify(bytes)).toMatchObject({ ok: false, outcome: "quarantined", reason: "malformed_pdf" });
    expect(await extractPdfTextLayer(bytes)).toMatchObject({ outcome: "parse_failed", notes: ["stream_decode_failed"] });
  });

  it("still refuses a /Length 150 bytes too long, which runs over the next object", async () => {
    const page = `4 0 obj\n${direct(PLAIN.length + 150)}\nstream\n${PLAIN}\nendstream\nendobj\n5 0 obj\n<< /T (${"x".repeat(300)}) >>`;
    const bytes = pdf(page.slice("4 0 obj\n".length));
    expect(await verify(bytes)).toMatchObject({ ok: false, outcome: "quarantined", reason: "malformed_pdf" });
    expect(await extractPdfTextLayer(bytes)).toMatchObject({ outcome: "parse_failed", notes: ["stream_decode_failed"] });
  });

  it("the decoder and the reader agree on every tail of up to two bytes and every three of line endings, whatever places the data", async () => {
    // Every tail over these bytes, read by /Length and up to `endstream`: capture's decision, the
    // reader's, and the bytes put out are the same, and only line endings are ever left over.
    const alphabet = ["\n", "\r", " ", "e"];
    const endings = ["\n", "\r"];
    const pairs = alphabet.flatMap((a) => alphabet.map((b) => a + b));
    const triples = endings.flatMap((a) => endings.flatMap((b) => endings.map((c) => a + b + c)));
    const tails = ["", ...alphabet, ...pairs, ...triples];
    for (const z of [PLAIN, endingIn("\n"), endingIn("\r"), endingIn("\r\n")]) {
      const inflated = bin(new Uint8Array(inflateSync(bytesOf(z))));
      for (const tail of tails) {
        for (const [dict, most] of [[direct(z.length + tail.length), 1], [ABSENT, 2], [direct(99_999_999), 1]] as const) {
          const bytes = pdf(`${dict}\nstream\n${z}${tail}endstream`);
          const label = JSON.stringify([z.slice(-2), tail, dict]);
          const stream = contentStream(bytes);
          const strict = inflateStrict(stream.flate.data, BUDGET, Number.POSITIVE_INFINITY, stream.flate);
          const read = await inflateStream(stream, BUDGET);
          expect(read.ok, label).toBe(strict.end === "ok");
          expect((await verify(bytes)).ok, label).toBe(read.ok);
          const count = tail.match(/^(?:\r\n|\r|\n)*$/) ? (tail.match(/\r\n|\r|\n/g) ?? []).length : Number.POSITIVE_INFINITY;
          const misfit = dict === direct(99_999_999) && /[\r\n]$/.test(z);
          expect(read.ok, label).toBe(count <= most && !(misfit && count === 0));
          if (read.ok) expect(bin(read.data), label).toBe(inflated);
        }
      }
    }
  }, 20_000); // some 350 small files, each hashed and inflated off the thread: slow only on a loaded machine
});

describe("a bomb in each tolerated shape is still caught", () => {
  // A bomb whose zlib stream ends in a line ending of its own, for the fourth shape.
  const bombEndingIn = (last: string): string => {
    for (let size = 4 * BUDGET; ; size += 1) {
      const z = bin(new Uint8Array(deflateSync(new Uint8Array(size).fill(size % 251), { level: constants.Z_BEST_SPEED })));
      if (last === "" ? !/[\r\n]$/.test(z) : z.endsWith(last)) return z;
    }
  };
  const bomb = bombEndingIn("");
  const good = `${direct(PLAIN.length)}\nstream\n${PLAIN}\nendstream`;
  it.each([
    ["one line ending too many", `${direct(bomb.length + 1)}\nstream\n${bomb}\nendstream`],
    ["spaces after stream", `${direct(bomb.length)}\nstream   \n${bomb}\nendstream`],
    ["spaces after stream, no /Length", `${ABSENT}\nstream   \r\n${bomb}\r\nendstream`],
    ["endstream straight after its data", `${INDIRECT}\nstream\n${bombEndingIn("\n")}endstream`],
    ["an empty stream by its /Length, the data behind it", `${direct(0)}\nstream\nendstream\nstream\n${bomb}\nendstream`],
  ])("%s", async (_label, content) => {
    // As the page's own content and as an object no page uses.
    expect(await verify(pdf(content))).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(await verify(pdf(good, `7 0 obj\n${content}\nendobj\n`))).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("the reader stops a bomb in a tolerated shape at its own budget", async () => {
    const bytes = pdf(`${direct(bomb.length + 1)}\nstream\n${bomb}\nendstream`);
    expect(await extractPdfTextLayer(bytes, { maxDecompressedBytes: BUDGET })).toMatchObject({ outcome: "parse_failed", notes: ["decompression_budget_exceeded"] });
  });

  it("streams in a tolerated shape are charged against the one budget: three that fit it alone are refused together", async () => {
    const part = bin(new Uint8Array(deflateSync(concatBytes([ascii("x"), new Uint8Array(0.4 * BUDGET)]))));
    const objects = (count: number) => Array.from({ length: count }, (_, i) => `${20 + i} 0 obj\n${direct(part.length + 1)}\nstream  \n${part}\nendstream\nendobj\n`).join("");
    expect(await verify(pdf(good, objects(2)))).toMatchObject({ ok: true });
    expect(await verify(pdf(good, objects(3)))).toMatchObject({ ok: false, reason: "decompression_bomb" });
  });

  it("a tolerated stream within the budget passes both, however large: the reader decodes it once", async () => {
    // Decoded, failed and decoded again, 0.7 of the budget would be 1.4 of it.
    const large = deflate(`${show()}${" ".repeat(0.7 * BUDGET)}`);
    const bytes = pdf(`${direct(large.length + 1)}\nstream\n${large}\nendstream`);
    expect(await verify(bytes)).toMatchObject({ ok: true });
    expect(await extractPdfTextLayer(bytes, { maxDecompressedBytes: BUDGET })).toMatchObject({ outcome: "extracted", text: TEXT });
  });

  it("stays linear on spaces after stream: 19 MB of them in one object, and in 4,000", async () => {
    for (const count of [1, 4_000]) {
      // Joined as bytes: 19 MB built as one string takes longer than the reading this times.
      const spaces = new Uint8Array(Math.floor(19_000_000 / count)).fill(0x20);
      const [head, tail] = bin(pdf(good, "HERE")).split("HERE") as [string, string];
      const after = bytesOf(`\n${PLAIN}\nendstream\nendobj\n`);
      const objects = Array.from({ length: count }, (_, i) => [bytesOf(`${20 + i} 0 obj\n${direct(PLAIN.length)}\nstream`), spaces, after]).flat();
      const bytes = concatBytes([bytesOf(head), ...objects, bytesOf(tail)]);
      const started = performance.now();
      expect(await verify(bytes, 64 * 1024 * 1024)).toMatchObject({ ok: true });
      expect(performance.now() - started).toBeLessThan(3000); // the limit cases on files this size take
    }
  });
});
