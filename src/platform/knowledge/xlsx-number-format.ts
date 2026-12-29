import { formatText, withFormatText, type FormatText } from "./number-format-text";
import { attr, decodeXmlText, elements, NAME_END, PREFIX } from "./xml-text";

/**
 * XLSX number formats (T-212): a numeric cell's evidence text is what Excel shows, not the stored
 * number. Dates and times become ISO-8601 (1900 or 1904 date system), percents become `12.5%` at full
 * precision. Every other format shows the number at Excel's own precision of 15 significant digits
 * (#863), not the shorter text a narrow column or `0.00` shows; a whole number is never changed, because
 * it may be a serial number. Text in the format, such as a unit, is added (`number-format-text.ts`). A style that cannot be resolved keeps the raw value with a visible note.
 * Only `xl/styles.xml` `numFmts`/`fonts`/`cellXfs` and `workbookPr` are read.
 */

export type NumberFormatKind = "general" | "date" | "datetime" | "time" | "elapsed" | "percent";

export interface XlsxNumberFormats {
  date1904: boolean;
  /** Format kind per `cellXfs` index (`null`: unresolvable), or `null` when there is no usable styles part. */
  xfKinds: readonly (NumberFormatKind | null)[] | null;
  /** The `cellXfs` indexes whose font is set as superscript (#1120). */
  superscriptXfs: ReadonlySet<number>;
  /** The fixed text of a format, per `cellXfs` index; `null` when the number cannot be shown with it (#1133). */
  xfTexts: ReadonlyMap<number, FormatText | null>;
}

// `[^<>]*` stops at the next tag, so many unclosed ones stay one linear scan.
const VERT_ALIGN = new RegExp(`<${PREFIX}vertAlign${NAME_END}[^<>]*>`);

/** Whether a `<font>` or a rich-text `<rPr>` is set as superscript. */
export function isSuperscript(formatXml: string): boolean {
  return attr(VERT_ALIGN.exec(formatXml)?.[0] ?? "", "val") === "superscript";
}

/** A styles part is metadata; past this many characters it is not parsed and styled values stay raw. */
export const MAX_STYLES_CHARS = 4 * 1024 * 1024;

/**
 * Excel refuses a number format code longer than 255 characters. A longer one is not classified
 * (its value stays raw with `number_format_unresolved`), which also bounds the regex work per code.
 */
export const MAX_FORMAT_CODE_CHARS = 255;

// Locale-independent built-in ids (ECMA-376 Part 1, 18.8.30). Others (e.g. 27-36, 50-81) are
// locale-specific: without a `numFmt` entry they are unresolvable.
const BUILTIN_KINDS = new Map<number, NumberFormatKind>([
  ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 37, 38, 39, 40, 41, 42, 43, 44, 48, 49].map(
    (id) => [id, "general"] as const,
  ),
  [9, "percent"],
  [10, "percent"],
  ...[14, 15, 16, 17].map((id) => [id, "date"] as const),
  ...[18, 19, 20, 21, 45, 47].map((id) => [id, "time"] as const),
  [22, "datetime"],
  [46, "elapsed"],
]);

// Start tags only, run inside a block cut with indexOf (`firstElement`). The block ends in `>`, so
// every `[^>]*>` attempt succeeds: a part full of unclosed tags stays one linear scan.
const startTags = (name: string) => new RegExp(`<${PREFIX}${name}${NAME_END}[^>]*>`, "g");
const NUM_FMT_TAG = startTags("numFmt");
const XF_TAG = startTags("xf");

const SECONDS_PER_DAY = 86_400;
// The last serial Excel shows as a date: 9999-12-31.
const MAX_SERIAL = { 1900: 2_958_465, 1904: 2_957_003 } as const;

/** Classifies a format code by its first section, ignoring quoted text, escapes and `[...]` modifiers. */
export function formatKind(code: string): NumberFormatKind {
  const section = code
    .replace(/"[^"]*"/g, "")
    .replace(/[\\_*]./g, "")
    .split(";")[0]
    ?.toLowerCase();
  if (section === undefined || section === "general") return "general";
  if (/\[(h+|m+|s+)\]/.test(section)) return "elapsed";
  const bare = section.replace(/\[[^\]]*\]/g, "");
  if (bare.includes("%")) return "percent";
  const time = /[hs]|am\/pm|a\/p/.test(bare);
  // `m` next to `h` or `s` is minutes; on its own it is a month.
  const date = /[dy]/.test(bare) || (!time && bare.includes("m"));
  if (date) return time ? "datetime" : "date";
  return time ? "time" : "general";
}

/** The first `name` element: its start tag only, or through its close tag; "" when unterminated. */
function firstElement(xml: string, name: string, through: "startTag" | "close"): string {
  const open = new RegExp(`<${PREFIX}${name}${NAME_END}`).exec(xml);
  if (!open) return "";
  const close = through === "startTag" ? ">" : `</${open[1] ?? ""}${name}>`;
  const end = xml.indexOf(close, open.index);
  return end < 0 ? "" : xml.slice(open.index, end + close.length);
}

export function readNumberFormats(
  stylesXml: string | null,
  workbookXml: string | null,
  notes: string[],
  maxChars = MAX_STYLES_CHARS,
): XlsxNumberFormats {
  const prTag = firstElement(workbookXml ?? "", "workbookPr", "startTag");
  const date1904 = ["1", "true"].includes(attr(prTag, "date1904") ?? "");
  const superscriptXfs = new Set<number>();
  const xfTexts = new Map<number, FormatText | null>();
  if (stylesXml === null) return { date1904, xfKinds: null, superscriptXfs, xfTexts };
  if (stylesXml.length > maxChars) {
    notes.push("styles_too_large");
    return { date1904, xfKinds: null, superscriptXfs, xfTexts };
  }

  // Only `<numFmts>`: a `<dxf>` (conditional format) may reuse an id for a different code.
  // Classified once per id, not once per `<xf>` that points at it.
  const custom = new Map<number, NumberFormatKind | null>();
  const customTexts = new Map<number, FormatText | null | undefined>();
  for (const [tag] of firstElement(stylesXml, "numFmts", "close").matchAll(NUM_FMT_TAG)) {
    const id = Number(attr(tag, "numFmtId"));
    const code = attr(tag, "formatCode");
    if (!Number.isInteger(id) || code === undefined) continue;
    const decoded = decodeXmlText(code);
    const kind = decoded.length > MAX_FORMAT_CODE_CHARS ? null : formatKind(decoded);
    custom.set(id, kind);
    // A date or a time is written in ISO form, without the format's own separators.
    customTexts.set(id, kind === "general" || kind === "percent" ? formatText(decoded) : undefined);
  }

  const raisedFonts = new Set<number>();
  if (stylesXml.includes("vertAlign")) {
    let font = 0;
    for (const fontXml of elements(firstElement(stylesXml, "fonts", "close"), "font")) {
      if (isSuperscript(fontXml)) raisedFonts.add(font);
      font += 1;
    }
  }

  // Only `<cellXfs>`: a cell's `s` indexes it, never `<cellStyleXfs>`.
  const xfKinds = [...firstElement(stylesXml, "cellXfs", "close").matchAll(XF_TAG)].map(([tag], index) => {
    if (raisedFonts.has(Number(attr(tag, "fontId") ?? "0"))) superscriptXfs.add(index);
    const id = Number(attr(tag, "numFmtId") ?? "0");
    const text = customTexts.get(id);
    if (text !== undefined) xfTexts.set(index, text);
    return custom.has(id) ? (custom.get(id) ?? null) : (BUILTIN_KINDS.get(id) ?? null);
  });
  return { date1904, xfKinds, superscriptXfs, xfTexts };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO-8601 rendering of a serial, or `null` when Excel would not show it as a date. */
function renderSerial(serial: number, kind: NumberFormatKind, date1904: boolean, notes: string[]): string | null {
  if (serial < 0 || serial >= MAX_SERIAL[date1904 ? 1904 : 1900] + 1) return null;
  const total = Math.round(serial * SECONDS_PER_DAY);
  const days = Math.floor(total / SECONDS_PER_DAY);
  const secs = total - days * SECONDS_PER_DAY;
  const clock = `${pad(Math.floor(secs / 3600) % 24)}:${pad(Math.floor(secs / 60) % 60)}:${pad(secs % 60)}`;
  // Always h:mm:ss, also for `[mm]:ss` and `[ss]`: a bare `90:00` could be read as 90 hours.
  if (kind === "elapsed") return `${Math.floor(total / 3600)}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
  if (kind === "time") return clock;

  let date: string;
  if (date1904) {
    date = new Date(Date.UTC(1904, 0, 1 + days)).toISOString().slice(0, 10);
  } else if (days === 0) {
    // Excel shows "1900-01-00", a day that does not exist; a date-time still has its time of day.
    if (kind !== "datetime") return null;
    notes.push("excel_1900_day_zero");
    return clock;
  } else if (days === 60) {
    // Excel keeps Lotus 1-2-3's 29 February 1900, a day that never existed; show what the author saw.
    notes.push("excel_1900_leap_day");
    date = "1900-02-29";
  } else {
    date = new Date(Date.UTC(1899, 11, days < 60 ? 31 + days : 30 + days)).toISOString().slice(0, 10);
  }
  return kind === "datetime" ? `${date}T${clock}` : date;
}

/** `digits` with the decimal point after the first `whole` of them: `String` writes `1e+21` and `1e-7`. */
function plainNumber(digits: string, whole: number): string {
  const significant = digits.replace(/0+$/, "");
  if (whole <= 0) return `0.${"0".repeat(-whole)}${significant}`;
  if (whole >= significant.length) return significant.padEnd(whole, "0");
  return `${significant.slice(0, whole)}.${significant.slice(whole)}`;
}

/** `n` as a percentage at 15 significant digits, in plain digits. */
function renderPercent(n: number): string {
  if (n === 0) return "0%";
  const [mantissa = "", exponent = "0"] = Math.abs(n).toExponential(14).split("e");
  // Three digits more left of the decimal point: one before it, and two once multiplied by 100.
  return `${n < 0 ? "-" : ""}${plainNumber(mantissa.replace(".", ""), Number(exponent) + 3)}%`;
}

const EXCEL_DIGITS = 15;
/** The longest number, without its sign, that Excel's formula bar shows without an exponent. */
const MAX_PLAIN_CHARS = 21;
const DECIMAL = /^[+-]?(\d*)(?:\.(\d*))?(?:[Ee]([+-]?\d+))?$/;
/** Of the 61 digits `toExponential(60)` writes, those past Excel's 15 when they are exactly a half. */
const HALF = "5".padEnd(61 - EXCEL_DIGITS, "0");

/**
 * The number stored as `raw` (`n` as a double) as Excel holds it. The text decides whether there is
 * anything to round, because a double cannot tell some 16-digit whole numbers apart. The rounding is
 * Excel's: from the double's exact value, with an exact half going towards zero.
 */
function renderGeneral(raw: string, n: number): string {
  const [, whole = "", fraction = "", exponent = "0"] = DECIMAL.exec(raw.trim()) ?? [];
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.search(/[1-9]0*$/) + 1;
  const beforePoint = digits.length - fraction.length + Number(exponent);
  if (significant <= EXCEL_DIGITS) return raw;
  // Every whole number that reaches this line has more than 15 digits before the point. Rounding would
  // write zeros over the last of them, so any number that long is kept. `n` is 0 when a double cannot hold it.
  if (beforePoint > EXCEL_DIGITS || n === 0) return raw;

  const [mantissa = "", power = "0"] = Math.abs(n).toExponential(60).split("e");
  const exact = mantissa.replace(".", "");
  const rounded = String(Number(exact.slice(0, EXCEL_DIGITS)) + (exact.slice(EXCEL_DIGITS) > HALF ? 1 : 0));
  // Rounding up can add a digit: 9.99... becomes 10.
  const shown = plainNumber(rounded, Number(power) + 1 + rounded.length - EXCEL_DIGITS);
  return shown.length > MAX_PLAIN_CHARS ? raw : `${n < 0 ? "-" : ""}${shown}`;
}

/** The evidence text for a numeric cell's raw `<v>` under the cell's `s` style index. */
export function displayNumber(raw: string, styleIndex: number, formats: XlsxNumberFormats, notes: string[]): string {
  const found = formats.xfKinds?.[styleIndex];
  // Style 0 is the default: with no styles part or no `cellXfs` it is General.
  const kind = found === undefined && styleIndex === 0 ? "general" : found;
  if (kind === undefined || kind === null) {
    notes.push("number_format_unresolved");
    return raw;
  }
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return raw;
  if (kind === "general" || kind === "percent") {
    const shown = kind === "general" ? renderGeneral(raw, n) : renderPercent(n);
    const text = formats.xfTexts.get(styleIndex);
    if (text === undefined) return shown;
    const full = text === null ? null : withFormatText(shown, text);
    if (full === null) notes.push("number_format_text_dropped");
    return full ?? shown;
  }
  const rendered = renderSerial(n, kind, formats.date1904, notes);
  if (rendered === null) notes.push("date_serial_out_of_range");
  return rendered ?? raw;
}
