import { describe, expect, it } from "vitest";

import { DOCX_MEDIA, XLSX_MEDIA } from "./object-validator";
import { storedFileHeaders } from "./stored-file";

/** Streaming is tested through its two callers: `cited-source.loopback.test.ts` and `review-file.test.ts`. */

describe("storedFileHeaders", () => {
  it.each([
    ["application/pdf", "source.pdf"],
    ["image/png", "source.png"],
    ["image/jpeg", "source.jpg"],
  ])("%s is inline and sandboxed", (mediaType, filename) => {
    expect(storedFileHeaders(mediaType)).toEqual({
      "content-type": mediaType,
      "content-disposition": `inline; filename="${filename}"`,
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
  });

  it.each([
    ["text/html", "source"],
    ["image/svg+xml", "source"],
    ["application/xhtml+xml", "source"],
    ["application/x-unknown", "source"],
    ["", "source"],
    ["constructor", "source"],
    // Near misses of an allow-listed type are not that type.
    ["application/pdf; charset=utf-8", "source"],
    ["APPLICATION/PDF", "source"],
    ['image/png"\r\nset-cookie: a=b', "source"],
    ["image/tiff", "source.tiff"],
    ["image/heic", "source.heic"],
    [DOCX_MEDIA, "source.docx"],
    [XLSX_MEDIA, "source.xlsx"],
  ])("%j is an attachment of no declared type", (mediaType, filename) => {
    expect(storedFileHeaders(mediaType)).toEqual({
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${filename}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
  });
});
