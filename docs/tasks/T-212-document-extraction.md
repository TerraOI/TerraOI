# T-212 DOCX/XLSX extraction and routing of scans and images

Lane: 2 · Week: 2 · Protected: no · Depends on: T-111, T-112, T-211 · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; #312, #380, #407, #691 and #707 (`_xHHHH_` escapes in XLSX strings, #464 item 7) merged) — earlier: claim `t-212-docx-xlsx-extract` [#224](https://github.com/TerraOI/TerraOI/pull/224): extractors + routing + mapper. Cloud loop wire merged as [#238](https://github.com/TerraOI/TerraOI/pull/238) (T-211 Cut E). Staging evidence owed (T-004 §20.8)
Plan refs: §7.1 (M1 file types), §7.2 steps 2–3 and "extraction executors", §7.5, §16 (ingestion row); F09, F10, F12

**Images at capture (#135):** capture checks an image's signature, size and digest only, and then routes it to the box. The box-side image parser is therefore the component that must treat image bytes as hostile.

## Supervisor rulings to apply (2026-12-23)
- **Office files over 2,000 cells or paragraphs** ([#534](https://github.com/TerraOI/TerraOI/issues/534)): up to
  2,000, one artifact per cell or paragraph, unchanged. Above it, an XLSX artifact is one row, headers in the
  text, with a range locator such as `Sheet2!A7:J7`, or a few consecutive rows if there are still too many. DOCX
  paragraphs are grouped within one section, never across two. A grouped artifact carries a note. Both
  2,000-row SQL limits stay.
  The passages of a sheet of up to 2,000 cells are rows too (`cellsAsRows`), with their headers and a range
  locator; its artifacts stay one per cell.
- **Word's automatic numbers** ([#762](https://github.com/TerraOI/TerraOI/issues/762), 2026-12-24): an automatic
  number is read like a typed one. It stands in front of the paragraph's text as Word shows it (`3.2 Compass check`),
  so a heading's section path carries it. A numbered clause that is not a heading keeps the path of the heading
  above it, or none. Bullets add nothing. A number that cannot be resolved is left out, with the note
  `numbering_unresolved`, and is never guessed.
- **Superscripts, symbols and equations** ([#1120](https://github.com/TerraOI/TerraOI/issues/1120), 2026-12-29):
  a superscript of only digits and signs is stored in Unicode (`10⁶`, `m²`), in Word and Excel, with neighboring
  superscript runs joined first. No step that stores, compares or shows a quote may use NFKC or NFKD, which turn
  `10⁶` into `106`. Superscript letters and all subscripts stay as they are. A Word symbol with a known meaning
  (the Symbol font, and the boxes, check marks and arrows of Wingdings) is stored as that character, any other as
  U+FFFD with the note `symbol_unreadable`. The same holds for a private-use character typed as text, by the font
  its run names. An equation is never stored as
  plain text; it leaves the note `equation_dropped`. Both notes show on the review card. A document read before
  this keeps its old text until it is uploaded again.
- **Word tables** ([#1133](https://github.com/TerraOI/TerraOI/issues/1133), 2026-12-29): one block per row,
  `| Heron |  | 8 |`, with a locator such as `Word table 1 row 3`. An empty cell keeps its place, a merged cell
  takes its columns, and a cell merged into the one above stays empty (text Word hides there leaves the note
  `merged_cell_text_dropped`). The first row is a header when Word marks it as one or the table has three or
  more columns; each passage then repeats it. Still one paragraph per block: a table with one column, a heading
  or a table inside it, a text box anchored in it, or a row over 8,000 characters. The #534 ruling on Excel stays.
- **PDF word gaps and lines** ([#649](https://github.com/TerraOI/TerraOI/issues/649)): in a `TJ` array an offset
  of -200 or lower is a space. Text on a new baseline starts a line; text moved along the same baseline gets
  one space. Positions that cannot be compared (after `cm`, or rotated) end the line.
- **PDF superscripts** ([#1133](https://github.com/TerraOI/TerraOI/issues/1133), 2026-12-29): digits and signs
  shown with a positive text rise (`Ts`) are stored in Unicode (`10⁶`), under the same limits as in #1120.
  **Not solved:** a digit that is moved up with `Td` or `Tm`, as many programs write it, says nothing about what
  moved. It still reads as `10` and `6` on two lines, with no note.
- **PDF string bytes** ([#650](https://github.com/TerraOI/TerraOI/issues/650)): a document that names only
  `WinAnsiEncoding` or only `MacRomanEncoding` is decoded with it (a byte it leaves undefined is U+FFFD;
  WinAnsi's `0xAD` is the hyphen the page shows, not a soft hyphen). One
  that names both, `Differences`, `MacExpertEncoding` or `Type3` goes to the local box, and so does one that
  names none and shows a byte outside 0x20-0x7E.
- **PDF form text** ([#651](https://github.com/TerraOI/TerraOI/issues/651)): a document whose pages use `Do` and
  that holds a Form XObject showing text, or one that cannot be read, goes to the local box
  (`form_xobject_text`). Images and forms without text do not route.
- **PDF words in pieces** ([#917](https://github.com/TerraOI/TerraOI/issues/917), 2026-12-24): a document of 20
  lines or more goes to the local box (`words_in_pieces`, no pages) when at least two lines in five are a piece
  of a word: one or two characters, a Latin letter and no digit, beside a line break the extractor had to assume,
  and next to another such line.
- **Spreadsheet numbers** ([#863](https://github.com/TerraOI/TerraOI/issues/863)): a number that is not a date,
  time or percent is rounded to the 15 significant digits Excel holds, so `4.3499999999999996` is `4.35`. Never
  changed: a whole number, any number with more than 15 digits before the decimal point, a result that would
  need an exponent, and a cell whose style is unresolved. `_xHHHH_` is decoded in formula text results too.
- **Text in a number format** ([#1133](https://github.com/TerraOI/TerraOI/issues/1133), 2026-12-29): `0.0" kg"`
  shows 120 as `120 kg`, so that is the cell's text. Only for one number with fixed text (quoted or escaped)
  around it; the digits stay as in #863. With more than one `0` before the decimal point a whole number is padded
  (`SN-00042`), and a negative number has its sign first. Several sections, a condition, a scaling comma, a
  fraction, an exponent, or padding that is not exact: the number stays bare, with the note
  `number_format_text_dropped`, which shows on the review card. Dates keep their ISO form.
- **Hidden cells** ([#463](https://github.com/TerraOI/TerraOI/issues/463), owner decision, 2026-12-24): a cell is
  extracted and marked when its sheet is `hidden` or `veryHidden`, or its row or column is hidden, also by a filter
  or by a size of zero. A cell stored under the text of a hidden header is marked too. The mark is `hidden: true`
  in the locator of each artifact and chunk that holds such a cell. A mixed row range or chunk is marked. The review
  page shows it. Chat shows no table location today; when it does, it must show the mark. A workbook extracted
  before this has no marks until it is extracted again.
- **PDF text budget** ([#865](https://github.com/TerraOI/TerraOI/issues/865) item 3): 1,000,000 characters a
  document and 100,000 a page. Past either, `parse_failed` with `text_budget_exceeded` and no pages, so the
  cloud extractor sends it to the local box. Owed by an operator: list the documents already published with
  `text_budget_exceeded`, which are incomplete, and parse them again.
- **Long PDFs** ([#763](https://github.com/TerraOI/TerraOI/issues/763), owner decision): a PDF over 200 pages goes to
  the local box as `over_page_count`, and one over the text budget as `parse_failed`. If the box cannot read it, the
  job ends with a named reason. It is never published in part. The box has no page limit of its own; its OCR time
  limit is 600 seconds, which leaves at least 120 seconds of the 900-second lease.
- **Extraction memory** ([#614](https://github.com/TerraOI/TerraOI/issues/614), 2026-12-24,
  [ADR-0026](../decisions/0026-extraction-memory-limits.md)): 64 MiB stays the total that decides a decompression
  bomb. Word and Excel extraction holds only the XML and relationship parts, at most 16 MiB; capture refuses
  more as `text_too_large`. A workbook with a listed sheet whose part is not in the file or was not held is refused
  (`sheet_part_missing`). A PDF with a page whose content streams are
  over 16 MiB together goes to the local box ([#959](https://github.com/TerraOI/TerraOI/issues/959)). Owed before release:
  run the largest accepted Word, Excel and PDF files on the staging Worker ([#946](https://github.com/TerraOI/TerraOI/issues/946)).

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **No artifact writer here** ([#135](https://github.com/TerraOI/TerraOI/issues/135)): the Owns item "artifact writer" becomes an **artifact mapper** — pure functions from extractor output to the `complete_parse_job_v1` artifact payload, with locators, tested against that contract. This packet writes nothing to the database and calls no job-API function; T-211's cloud loop stores the result.
- **Capture** ([#135](https://github.com/TerraOI/TerraOI/issues/135)): this packet opens capture for images (PNG/JPEG/TIFF/HEIC) and OOXML (DOCX/XLSX) in the validator, in the same PR as the extractors and their limits. Every verified object is still queued as `cloud_worker`; the routing decision sends images, scans and failed text layers to the box through T-211's retarget. Capture stays unaware of executors (`040_knowledge_uploads.test.sql:406-409` stands). The data class is inherited from the collection, as today.
- **Done evidence:** merges on `pnpm verify` and the unit and mapper tests. The staging run is **deferred, not waived** (COORDINATION §6a) until T-211's cloud loop, [#146](https://github.com/TerraOI/TerraOI/issues/146) and T-113's chunk writer are merged; the PR says so.

## Goal
Company1's office files become citable knowledge: digital PDF, DOCX, XLSX and form JSON are extracted
by the bounded cloud worker with page, section and sheet/row/column locators, while scanned PDFs,
images and PDFs whose text layer fails a quality check are routed to the local-box worker — and every
parser failure stays visible instead of becoming an empty "successful" source.

## Owns (may edit)
- `src/platform/knowledge/` (validator, type sniffing, the routing decision, DOCX and XLSX extractors,
  text-layer quality check, artifact writer)
- `src/platform/knowledge/*.test.ts`, `src/platform/knowledge/fixtures/` (synthetic files only),
  `evals/retrieval/` locator fixtures
- no migration is expected; if a state or routing check needs SQL, one new
  `supabase/migrations/YYYYMMDDHHMMSS_<snake_name>.sql` with the timestamp agreed in the daily sync —
  migrations are protected and merged migrations are never edited
- **[#66](https://github.com/TerraOI/TerraOI/issues/66):** the routing decision and the text-layer quality
  check are pure, tested functions here; this packet writes nothing to `ingestion_jobs`. Moving an
  `extract` job to the box is T-211's `retarget_extract_job_v1`

## Must not edit
`workers/` and `localbox/` (T-211), `src/contracts/`, merged migrations, `src/platform/gateway/`,
`src/platform/retrieval/` (T-114), and no real client document anywhere (AGENTS.md §4.7)

## Contract
[`IngestionJobPayload`](../../src/contracts/ingestion-job.ts) chooses the executor (`cloud_worker` vs
`local_box`, the latter only for stage `extract`) and carries `parserGeneration` for the stage
idempotency key; [`DataClass`](../../src/contracts/data-class.ts) plus `maxDataClass` are inherited
from the collection. Locator output must be expressible as
[`EvidenceRef`](../../src/contracts/answer.ts) chunk spans, so a citation can name a sheet row. Rules:
[docs/contracts/knowledge-and-jobs.md](../../docs/contracts/knowledge-and-jobs.md). Any parser library
added is listed with its reason in the PR (AGENTS.md §6) and runs only in the bounded worker.

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is
still unproven.

- [x] positive: `src/platform/knowledge/xlsx-extract.test.ts` — a row keeps sheet, row and column
      locators plus header context, so "Sheet2!B7 under header *Payload capacity*" is citable —
      `xlsx-extract.test.ts:379` (this exact case, through the artifact locator), `:30`, `:411` (no
      header carried across sheets)
- [x] positive: `src/platform/knowledge/docx-extract.test.ts` — headings keep their section path with their
      number, typed or automatic; a numbered clause that is not a heading keeps its number in its text, under the
      section path of the heading above it, or none; an automatic number that cannot be resolved is left out with
      the note `numbering_unresolved`; and units survive as text instead of being retyped by a model
      ([#762](https://github.com/TerraOI/TerraOI/issues/762)) — typed: `docx-extract.test.ts:43` (numbered heading,
      "2 m" kept), `:610` (body text under its clause), `:624`, `:629`, `:642` (clause styles by outline level);
      automatic: `docx-numbering.test.ts:61` (heading and clause), `:79` (over 2,000 clauses), `:97`
      (style, `numId` 0), `:133` (restarts, overrides), `:243` (not resolved), `:284` (hostile part)
- [x] negative: formulas are read as cached values and never evaluated; macros, external links, remote
      references and instruction text inside a file are stored as data, never executed or obeyed
      (AGENTS.md §4.8) — XLSX macro `xlsx-extract.test.ts:82`, cached values
      `xlsx-extract.test.ts:45`, external link `:52`; DOCX macro and instruction text
      `docx-extract.test.ts:51`, remote references `:143`, `:158`; PDF actions
      `pdf-text-extract.test.ts:1795`
- [x] negative: routing — a scanned PDF, a PNG/JPEG/TIFF/HEIC image and a PDF whose text layer fails the
      quality check get `executor: local_box`; a digital PDF, DOCX or XLSX gets `cloud_worker`; an
      unsupported type is rejected with a clear message, never half-ingested — every listed route
      `extract-routing.test.ts:7`, `:13`, quality check `text-layer-quality.test.ts:6`, `:11`,
      `workers/cloud-extractor.test.ts:148`, `:242`; an unsupported type gets
      the exact message and creates no version, job or event `upload-session.test.ts:903`, and is
      quarantined `object-validator.test.ts:164`, `:236`
- [x] negative: a `source_version` id from another tenant is refused by the composite FK, and a
      `client_confidential` version is never handed to a cloud or third-party OCR route its data class
      does not clear (plan §12.4) — composite FK 045: 96 (`:774`), 020: 59 (`:656`); clearance 045:
      113-115 (`:879`-`:890`), 134-135 (`:1066`, `:1072`, no unnamed executor clears anything). Under
      #152 our own cloud worker is cleared for `client_confidential`
- [x] failure: a corrupt DOCX (bad zip), an encrypted PDF, an XLSX with formula errors or no cells and a
      decompression bomb each end in `quarantined`/`failed` with a safe reason code and visible parse
      warnings; an over-page PDF goes to the local box as `over_page_count`, and if the box cannot read it
      the job ends with a named reason, never published in part
      ([#763](https://github.com/TerraOI/TerraOI/issues/763)) — over-page
      `workers/cloud-extractor.test.ts:267`, box failures `localbox/ocr-pull.engine-faults.test.ts:198`,
      time limit `localbox/box-extractor.test.ts:164`; corrupt DOCX `docx-extract.test.ts:210`, bomb `:229`,
      encrypted PDF `object-validator.test.ts:256`, XLSX errors and no cells `xlsx-extract.test.ts:109`, `:302`
- [x] duplicate and out-of-order stage events for the same
      `(org, source, version, stage, parserGeneration)` produce exactly one artifact set — 045:
      duplicate 66-68 (`:600`-`:607`), unique artifact key 100 (`:789`), late completion after a newer
      lease 77 (`:669`), replayed event 162-163 (`:1353`, `:1358`); 020: 79 (`:743`, one job per stage
      key)

## Done evidence
`pnpm verify`, plus `pnpm db:test` if SQL landed; staging: upload a synthetic DOCX and XLSX for company1
and show the stored locators, then upload a scanned PDF and show it waiting for the local box.

## Out of scope
OCR engines and leases (T-211), connectors and their ACL mapping (deferred after M1), PPT/CAD/email
formats, chunking and embedding (T-113), table-extraction tuning beyond the pilot caps (§8.3).
