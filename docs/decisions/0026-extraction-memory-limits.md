# ADR-0026 What document extraction may hold in memory

Status: **accepted** by the owner ([ruling on #614](https://github.com/TerraOI/TerraOI/issues/614), 2026-12-24; decision 4 widened to the whole page by the [ruling on #959](https://github.com/TerraOI/TerraOI/issues/959), 2026-12-25) · Date: 2026-12-24 · Deciders: the repository owner; Lane 2 (implementation, T-212)
Plan refs: §7.2 steps 1–3, §7.5; F09, F10, F12
Related: [ADR-0005](0005-ocr-job-api-and-artifact-home.md) (routing to the local box)

## Context

Capture and cloud extraction both let one document inflate to 64 MiB, and each runs in a Worker isolate of 128 MB. The extractors held everything a Word or Excel file inflated to, images included, and then decoded the text parts to strings. A file that capture accepted could need more than 128 MB to extract. No plan section fixed the 64 MiB figure or said what may be held.

## Decision

1. **64 MiB stays the total limit** (`MAX_DECOMPRESSED_BYTES`, `maxDecompressedBytes`). It decides what is a decompression bomb. Bytes are counted against it and dropped, not kept.
2. **Word and Excel extraction holds only the XML and relationship parts**: the parts whose name ends in `.xml` or `.rels`, in any case. Images and all other parts are counted, never held.
3. **Those parts may inflate to at most 16 MiB in total** (`MAX_OFFICE_TEXT_BYTES`). Capture refuses a larger file as `quarantined` with the reason `text_too_large` and the message "This file holds more text than this workspace can read. Split it into smaller files."
4. **A PDF with a page whose content streams are over 16 MiB together goes to the local box** (`maxPageStreamBytes`), with no pages. The streams of a page are joined and held whole while it is read. The count is of the bytes joined, inflated or stored uncompressed, and a stream counts each time the page lists it. Bytes past the limit are not kept.
5. Capture and extraction use one reader and one count (`scanZipEntries`). The count is of the bytes that really inflate, not of the size the file declares, so a file that capture accepts is not refused later for this limit.
6. A file that is over both limits is refused as a bomb.

## Consequences

- A small Word file with many images is extracted. Before, its images were held too.
- Some real files are now refused at capture, for example a workbook with a very large shared-strings part. The person is told to split the file.
- A file captured before this limit and over it ends as `unsupported_document` in the extractor, with the note `text_too_large`. The box has no reader for Word or Excel.
- The closed list of upload reason codes gains `text_too_large`, in the table CHECK and in `record_upload_outcome_v1`.
- At the limits an Office extraction holds about 20 MiB of file and 16 MiB of parts, and 16 to 32 MiB for the largest part as a string, plus what the parser builds from it. **This is arithmetic, not a measurement.** Before release, the largest accepted Word, Excel and PDF files are to be run on the staging Worker.
- The PDF limit is for each page, however many streams it is made of. A Form XObject and an object stream read after the pages are still bounded only by the 64 MiB total.

## Alternatives considered

- Lower both budgets to about 32 MiB: rejected. It refuses files for their images, which nobody needs to hold.
- Send large Office files to the local box: not possible, the box has no reader for them.
- Keep 64 MiB and accept running out of memory: rejected.
