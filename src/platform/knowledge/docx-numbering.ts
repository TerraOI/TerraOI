import { attr, decodeXmlText } from "./xml-text";

/**
 * Word's automatic paragraph numbers (#762), from `word/numbering.xml` and `word/styles.xml`. The counting
 * rules are Word's own, read from Word 16 for synthetic files; where the open specification says otherwise,
 * Word wins, because a citation must show what the reader sees. What Word shows differently from view to
 * view, or what the file does not define, is unresolved: a number is never guessed.
 */

/** `<w:name attributes>`, read once each: the look-ahead leaves one length for the name, so nothing is re-scanned. */
const TAG = /<(\/?)w:(\w+)(?=[\s/>])([^<>]*)>/g;
const LEVELS = 9;
/** Lists, levels and overrides held for one document, or styles. Word's own files stay far below it. */
const MAX_DEFINITIONS = 100_000;
/** Word itself gives up on a longer chain of base styles; a cycle ends here too. */
const MAX_STYLE_DEPTH = 10;
/** A number as shown, and the text it is made from: every paragraph of a list repeats it. */
const MAX_NUMBER_CHARS = 64;
const MAX_START = 32_767;
/** A value that is there but cannot be used. No level, list or start has it. */
const INVALID = -1;

interface Level {
  /** Decimal when absent. */
  format?: string;
  text: string;
  start?: number;
  restart?: number;
  /** The paragraph style this level belongs to. */
  style?: string;
  digitsOnly?: boolean;
  /** Nothing between the number and the text. */
  glued?: boolean;
}

/** An abstract numbering definition, with the count that all its lists share. */
interface Definition {
  levels: (Level | undefined)[];
  /** The list style this definition is, and the one whose definition it uses. */
  styleLink?: string;
  numStyleLink?: string;
  /** The last number of each level; undefined before its first paragraph and after a restart. */
  counts: (number | undefined)[];
  /** What a restarted level begins with: the start of the list whose paragraph restarted it. */
  restarts: number[];
  /** Lists whose start override has been applied: that happens once. */
  overridden: Set<number>;
  /** A paragraph could not be counted, so no later number of this definition is certain. */
  lost: boolean;
}

interface List {
  definition: number;
  levels: (Level | undefined)[];
  starts: (number | undefined)[];
}

interface ParagraphProps {
  style?: string;
  numId?: number;
  ilvl?: number;
  hidden?: boolean;
  removed?: boolean;
  endsSection?: boolean;
}

interface Style extends ParagraphProps {
  basedOn?: string;
  /** `w:outlineLvl`: 0 to 8 are heading levels 1 to 9, and 9 is body text. */
  outline?: number;
}

export interface NumberingParts {
  /** `word/numbering.xml` and `word/styles.xml`, or null when the package has no such part. */
  numbering: string | null;
  styles: string | null;
}

export interface ParagraphPlace {
  empty: boolean;
  textBox: boolean;
  /** In a table cell merged into the one above it, whose content Word does not show. */
  mergedCell: boolean;
}

const val = (tag: string) => attr(tag, "w:val");
const isOn = (tag: string) => !["0", "false", "off"].includes(val(tag) ?? "1");
const int = (value: string | undefined) => (value !== undefined && /^\d{1,9}$/.test(value) ? Number(value) : INVALID);

/** Notes one tag of a paragraph's or a style's properties. The first of a kind counts. */
function readProp(props: ParagraphProps, name: string, tag: string): void {
  if (name === "numId") props.numId ??= int(val(tag));
  else if (name === "ilvl") props.ilvl ??= int(val(tag));
  else if (name === "vanish") props.hidden ??= isOn(tag);
  // A style separator: Word runs the next paragraph on, and numbers this one as usual.
  else if (name === "specVanish") props.hidden = false;
}

function paragraphProps(pXml: string): ParagraphProps {
  const props: ParagraphProps = {};
  const start = pXml.search(/<w:pPr[\s>]/);
  const end = start < 0 ? -1 : pXml.indexOf("</w:pPr>", start);
  if (end < 0) return props;
  for (const [, closing, name = "", tag = ""] of pXml.slice(start, end).matchAll(TAG)) {
    // What follows is how the paragraph was before a tracked change.
    if (name === "pPrChange") break;
    if (closing) continue;
    if (name === "pStyle") props.style ??= val(tag);
    else if (name === "del" || name === "moveFrom") props.removed = true;
    else if (name === "sectPr") props.endsSection = true;
    else readProp(props, name, tag);
  }
  return props;
}

export interface Styles {
  byId: Map<string, Style>;
  /** The style of a paragraph that names none, or one that is not there. */
  normal?: string;
}

export function parseStyles(xml: string): Styles | null {
  const styles: Styles = { byId: new Map() };
  let style: Style | null = null;
  for (const [, closing, name = "", tag = ""] of xml.matchAll(TAG)) {
    if (name === "style") {
      style = null;
      const id = attr(tag, "w:styleId");
      if (closing || id === undefined) continue;
      if (styles.byId.size === MAX_DEFINITIONS) return null;
      styles.byId.set(id, (style = {}));
      if (attr(tag, "w:type") === "paragraph" && /^(?:1|true|on)$/.test(attr(tag, "w:default") ?? "")) styles.normal = id;
    } else if (name === "tblStylePr") {
      // Properties of a part of a table, up to the end of the style.
      style = null;
    } else if (style !== null && !closing) {
      if (name === "basedOn") style.basedOn ??= val(tag);
      else if (name === "outlineLvl") style.outline ??= /^\d$/.test(val(tag) ?? "") ? Number(val(tag)) : undefined;
      else readProp(style, name, tag);
    }
  }
  return styles;
}

/** What a paragraph takes from its style and that style's bases, nearest first. */
function inherited(styles: Styles | null, id: string | undefined): Style & { chain: string[]; broken: boolean } {
  const props: Style & { chain: string[]; broken: boolean } = { chain: [], broken: styles === null && id !== undefined };
  let at = id !== undefined && styles?.byId.has(id) ? id : styles?.normal;
  while (at !== undefined) {
    const style = styles?.byId.get(at);
    if (style === undefined) break;
    if (props.chain.length === MAX_STYLE_DEPTH) return { ...props, broken: true };
    props.chain.push(at);
    props.numId ??= style.numId;
    props.ilvl ??= style.ilvl;
    props.hidden ??= style.hidden;
    props.outline ??= style.outline;
    at = style.basedOn;
  }
  return props;
}

/** The outline level a paragraph takes from its style, or undefined when no style gives one. */
export function styleOutline(styles: Styles | null, id: string | undefined): number | undefined {
  return inherited(styles, id).outline;
}

function readLevelTag(level: Level, name: string, tag: string): void {
  if (name === "start") level.start ??= int(val(tag));
  else if (name === "lvlRestart") level.restart ??= int(val(tag));
  else if (name === "pStyle") level.style ??= val(tag);
  else if (name === "isLgl") level.digitsOnly = isOn(tag);
  else if (name === "suff") level.glued = val(tag) === "nothing";
  else if (name === "lvlText") level.text = decodeXmlText(val(tag) ?? "");
  // The first one: a custom format comes with a plain fallback, which is not what Word shows.
  else if (name === "numFmt") level.format ??= val(tag);
}

interface Numbering {
  definitions: Map<number, Definition>;
  lists: Map<number, List>;
}

function parseNumbering(xml: string): Numbering | null {
  const definitions: Numbering["definitions"] = new Map();
  const lists: Numbering["lists"] = new Map();
  const byNsid = new Map<number, Definition>();
  let id = INVALID;
  let definition: Definition | null = null;
  let list: List | null = null;
  let overridden = INVALID;
  let level: Level | null = null;
  let held = 0;
  for (const [, closing, name = "", tag = ""] of xml.matchAll(TAG)) {
    if (closing) {
      if (name === "lvl") level = null;
      else if (name === "abstractNum") definition = null;
      else if (name === "num") list = null;
      continue;
    }
    if (["abstractNum", "num", "lvl", "lvlOverride"].includes(name) && ++held > MAX_DEFINITIONS) return null;
    if (name === "abstractNum") {
      id = int(attr(tag, "w:abstractNumId"));
      definition = { levels: [], counts: [], restarts: [], overridden: new Set(), lost: false };
      definitions.set(id, definition);
    } else if (name === "num") {
      list = { definition: INVALID, levels: [], starts: [] };
      lists.set(int(attr(tag, "w:numId")), list);
    } else if (name === "lvl") {
      const at = list === null ? int(attr(tag, "w:ilvl")) : overridden;
      level = { text: "" };
      const owner = list ?? definition;
      if (owner !== null && at >= 0 && at < LEVELS) owner.levels[at] = level;
    } else if (level !== null) {
      readLevelTag(level, name, tag);
    } else if (list !== null) {
      if (name === "abstractNumId") list.definition = int(val(tag));
      else if (name === "lvlOverride") overridden = int(attr(tag, "w:ilvl"));
      else if (name === "startOverride" && overridden >= 0 && overridden < LEVELS) list.starts[overridden] = int(val(tag));
    } else if (definition !== null) {
      if (name === "styleLink") definition.styleLink = val(tag);
      else if (name === "numStyleLink") definition.numStyleLink = val(tag);
      else if (name === "nsid" && /^[\da-f]{1,8}$/i.test(val(tag) ?? "")) {
        // Two definitions with one nsid are one to Word: the first.
        const nsid = Number.parseInt(val(tag) ?? "", 16);
        const same = byNsid.get(nsid);
        if (same === undefined) byNsid.set(nsid, definition);
        else definitions.set(id, same);
      }
    }
  }
  return { definitions, lists };
}

const ROMAN: readonly [number, string][] = [
  [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
];

function roman(count: number): string {
  let out = "";
  let left = count;
  for (const [value, digits] of ROMAN) for (; left >= value; left -= value) out += digits;
  return out;
}

/** `count` as Word writes it, or null for a format that is not known here or depends on the language. */
function formatCount(count: number, format: string): string | null {
  if (format === "none" || format === "bullet") return "";
  if (format === "decimal") return String(count);
  if (format === "decimalZero") return String(count).padStart(2, "0");
  // a to z, then aa, bb, up to thirty letters.
  if (/^(?:lower|upper)Letter$/.test(format) && count >= 1 && count <= 780) {
    const letters = String.fromCharCode(97 + ((count - 1) % 26)).repeat(Math.ceil(count / 26));
    return format === "upperLetter" ? letters.toUpperCase() : letters;
  }
  if (/^(?:lower|upper)Roman$/.test(format) && count >= 1 && count <= 3999) {
    return format === "upperRoman" ? roman(count).toUpperCase() : roman(count);
  }
  return null;
}

/** Whether the text of level `at` names no level under it and holds no other percent sign. */
function isLevelText(text: string, at: number): boolean {
  return text.length <= MAX_NUMBER_CHARS && [...text.matchAll(/%(.?)/gs)].every(([, digit = ""]) => /^[1-9]$/.test(digit) && Number(digit) <= at + 1);
}

/**
 * Whether Word applies a list's overrides level by level. When some give a start and others a format, Word
 * mixes them up, and a format that also changes when its level restarts is not applied to every paragraph.
 */
function hasClearOverrides(list: List, levels: readonly (Level | undefined)[]): boolean {
  const all = Array.from({ length: LEVELS }, (_, i) => ({ start: list.starts[i], level: list.levels[i], base: levels[i] }));
  const mixed = all.some((o) => o.start !== undefined) && all.some((o) => o.level !== undefined);
  return all.every(
    (o) => (!mixed || (o.start === undefined) === (o.level === undefined)) && (o.level === undefined || o.level.restart === o.base?.restart),
  );
}

/**
 * A function that takes a document's paragraphs in order, every one of them, and gives each the text Word
 * shows before it: a number and the space after it, or "" for none. Null when it cannot be resolved.
 */
export function paragraphNumbers(parts: NumberingParts, styles: Styles | null): (pXml: string, place: ParagraphPlace) => string | null {
  const numbering = parts.numbering === null ? null : parseNumbering(parts.numbering);

  const findList = (numId: number) => {
    const list = numbering?.lists.get(numId);
    const definition = numbering?.definitions.get(list?.definition ?? INVALID);
    return list === undefined || definition === undefined ? null : { list, definition };
  };

  return (pXml, place) => {
    const own = paragraphProps(pXml);
    if (own.numId === 0) return "";
    const style = inherited(styles, own.style);
    if (style.broken && (own.numId === undefined || own.ilvl === undefined) && parts.numbering !== null) return null;
    const numId = own.numId ?? style.numId;
    if (numId === undefined || numId === 0) return "";

    const found = findList(numId);
    if (found === null) return null;
    const { list, definition } = found;
    let { levels } = definition;
    if (definition.numStyleLink !== undefined) {
      const linked = findList(styles?.byId.get(definition.numStyleLink)?.numId ?? INVALID)?.definition;
      if (linked?.styleLink !== definition.numStyleLink) return null;
      ({ levels } = linked);
    }
    const { counts, restarts, overridden } = definition;
    const levelAt = (i: number) => list.levels[i] ?? levels[i];
    // What this list restarts a level at, and what the level begins with when nothing else is said.
    const startAt = (i: number) => list.levels[i]?.start ?? list.starts[i] ?? levels[i]?.start ?? 0;
    const nextAt = (i: number) => restarts[i] ?? levels[i]?.start ?? 0;
    const canCount = (i: number) => {
      const restart = levelAt(i)?.restart;
      return (
        levelAt(i) !== undefined &&
        [startAt(i), nextAt(i)].every((start) => start >= 0 && start <= MAX_START) &&
        // Word drops a level told to restart after the one just above it, which is the default.
        (restart === undefined || (restart >= 0 && restart < i))
      );
    };

    const at = own.ilvl ?? style.ilvl ?? 0;
    const level = levelAt(at);
    const isBullet = level?.format === "bullet";
    // Word counts a text box apart from the body.
    if (place.textBox) return isBullet ? "" : null;
    if (place.mergedCell || (place.empty && own.endsSection)) return "";
    // A style on a level that belongs to another style: Word shows no number, and counts none.
    const fromStyle = own.numId === undefined && own.ilvl === undefined;
    if (fromStyle && level?.style !== undefined && styles?.byId.has(level.style) && !style.chain.includes(level.style)) return "";

    const skipped = Array.from({ length: Math.min(at, LEVELS) }, (_, i) => i).filter((i) => counts[i] === undefined);
    definition.lost ||=
      level === undefined ||
      !canCount(at) ||
      !hasClearOverrides(list, levels) ||
      !(isBullet || isLevelText(level.text, at)) ||
      own.removed === true ||
      (own.hidden ?? style.hidden) === true ||
      skipped.some((i) => !canCount(i) || startAt(i) !== nextAt(i) || levelAt(i)?.restart !== undefined);
    if (level === undefined || definition.lost) return isBullet ? "" : null;

    for (const i of skipped) counts[i] = nextAt(i);
    const count = counts[at];
    if (list.starts[at] !== undefined && !overridden.has(numId)) {
      counts[at] = startAt(at);
      overridden.add(numId);
    } else {
      counts[at] = count === undefined ? nextAt(at) : count + 1;
    }
    for (let i = at + 1; i < LEVELS; i += 1) {
      if (at >= (levelAt(i)?.restart ?? i)) continue;
      counts[i] = undefined;
      restarts[i] = startAt(i);
    }
    if (isBullet) return "";

    let resolved = true;
    const shown = level.text.replace(/%(\d)/g, (_, digit: string) => {
      const i = Number(digit) - 1;
      const format = levelAt(i)?.format ?? "decimal";
      const inDigits = level.digitsOnly && !["none", "bullet", "decimalZero"].includes(format);
      const text = formatCount(counts[i] ?? INVALID, inDigits ? "decimal" : format);
      resolved &&= text !== null;
      return text ?? "";
    });
    if (!resolved || shown.length > MAX_NUMBER_CHARS) return null;
    const number = shown.replace(/\s+/g, " ").replaceAll("\u0000", "\uFFFD").trimStart();
    return number === "" || level.glued ? number : `${number.trimEnd()} `;
  };
}

/** Whether the paragraph after `gap`, the markup since the last one, is in a cell merged into the one above it. */
export function isInMergedCell(gap: string, before: boolean): boolean {
  if (!gap.includes("w:tc")) return before;
  let merged = before;
  for (const [, closing, name = "", tag = ""] of gap.matchAll(TAG)) {
    // The cell as it was before a tracked change.
    if (name === "tcPrChange") break;
    if (name === "tc") merged = false;
    else if (name === "vMerge" && !closing) merged = val(tag) !== "restart";
  }
  return merged;
}
