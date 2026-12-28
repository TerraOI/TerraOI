import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { AdversarialClass, CaseType, EvalCase } from "@/contracts/eval-case";

/**
 * Shared validators for T-315: the case files (plan §14.1), and the scan that keeps client text out of
 * every file in `evals/` (AGENTS.md §4.7, FAQ-0019). Client names are not checked here: that list is a
 * secret, and its check waits for #333.
 */

const SYNTH_FIXTURE = /^SYNTH-[A-Z0-9-]+$/;
const SOURCE_WITH_LOCATOR = /^SYNTH-[A-Z0-9-]+ (?:page|section|form_field|sheet):/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Patterns that indicate client-identifying or secret material in a committed file. */
const CLIENT_IDENTIFYING: readonly RegExp[] = [
  /\b[A-Z0-9._%+-]+@(?!company[12]\.test\b|terraoi\.test\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/i,
  /storage\/v1\//i,
  /\/object\/sign\//i,
  /\bs3:\/\//i,
  /\bsk-[a-zA-Z0-9]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\./, // JWT-shaped
  // Storage object keys.
  new RegExp(`\\b${UUID}/${UUID}\\b`, "i"),
  /\bknowledge\/[\w-]+\/[\w.-]+/i,
  // SharePoint: a Graph site id (`host,<uuid>,<uuid>`), a site, team or share address, and a OneDrive host.
  new RegExp(`\\b[a-z0-9-]+\\.sharepoint\\.com,${UUID},${UUID}`, "i"),
  /\b[a-z0-9-]+\.sharepoint\.com\/(?:sites|teams|:)/i,
  /\b[a-z0-9-]+-my\.sharepoint\.com\b/i,
];

/**
 * A longer run in double quotes counts as a quoted document sentence. A heuristic (FAQ-0019): single
 * quotes, block quotes and text pasted without quotes are not caught.
 */
const MAX_QUOTED_WORDS = 11;
const QUOTED_RUN = /["“]([^"“”]+)["”]/g;

export function listExpertCaseFiles(expertDir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(expertDir)) {
    const full = join(expertDir, name);
    if (name.endsWith(".json") && statSync(full).isFile()) out.push(full);
  }
  const drafts = join(expertDir, "drafts");
  try {
    if (statSync(drafts).isDirectory()) {
      for (const name of readdirSync(drafts)) {
        if (!name.endsWith(".json")) continue;
        out.push(join(drafts, name));
      }
    }
  } catch {
    // no drafts/
  }
  return out.sort();
}

export function loadAndParseCase(path: string, expectedExpertKey: string): EvalCase {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const parsed = EvalCase.parse(raw);
  const stem = basename(path, ".json");
  if (parsed.caseId !== stem) {
    throw new Error(`${path}: caseId '${parsed.caseId}' does not match file stem '${stem}'`);
  }
  if (parsed.expertKey !== expectedExpertKey) {
    throw new Error(`${path}: expertKey '${parsed.expertKey}' does not match folder '${expectedExpertKey}'`);
  }
  if (parsed.status !== "drafted") {
    throw new Error(`${path}: an approved case is never committed; it stays in the database (#963)`);
  }
  if (parsed.expectedFixtures.length === 0) {
    throw new Error(`${path}: a committed draft names a synthetic document; one for real documents stays in the database (#999)`);
  }
  return parsed;
}

export function assertSourceAndLocator(caseFile: EvalCase, path: string): void {
  const source = caseFile.expectedSource.trim();
  if (source.length === 0) {
    throw new Error(`${path}: expectedSource must name a source/locator`);
  }
  if (/^none\b/.test(source)) {
    if (caseFile.expectedAnswerStatus === "answered") {
      throw new Error(`${path}: a case that expects an answered question must name its source`);
    }
  } else if (!source.startsWith("SYNTH-")) {
    throw new Error(`${path}: expectedSource must start with a SYNTH-… fixture (AGENTS.md §4.7)`);
  } else if (!SOURCE_WITH_LOCATOR.test(source)) {
    throw new Error(`${path}: expectedSource needs a locator (page:, section:, form_field: or sheet:)`);
  }
  for (const fixture of caseFile.expectedFixtures) {
    if (!SYNTH_FIXTURE.test(fixture)) {
      throw new Error(`${path}: fixture '${fixture}' must be SYNTH-… (AGENTS.md §4.7)`);
    }
  }
  if (!CaseType.options.includes(caseFile.caseType)) {
    throw new Error(`${path}: caseType '${caseFile.caseType}' is not a §14.1 case type`);
  }
}

/** The decoded strings of a JSON text, so its own quote marks and escapes hide nothing; else the text. */
function segments(text: string): string[] {
  const strings: string[] = [];
  try {
    JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === "string") strings.push(value);
      return value;
    });
    return strings;
  } catch {
    return [text];
  }
}

function findPatternHits(text: string): string[] {
  return CLIENT_IDENTIFYING.flatMap((pattern) => pattern.exec(text)?.[0] ?? []);
}

export function findClientIdentifyingHits(text: string): string[] {
  const parts = segments(text);
  const quotes = parts.flatMap((part) =>
    [...part.matchAll(QUOTED_RUN)].filter((run) => run[1]!.trim().split(/\s+/).length > MAX_QUOTED_WORDS).map((run) => run[0]),
  );
  // The raw text too: it also holds the JSON keys.
  return [...new Set([text, ...parts].flatMap(findPatternHits)), ...quotes];
}

/** In code a long string in quotes is no quotation, so only the patterns apply. */
const SCAN_BY_EXTENSION: Readonly<Record<string, (text: string) => string[]>> = {
  ".json": findClientIdentifyingHits,
  ".md": findClientIdentifyingHits,
  ".ts": findPatternHits,
  ".sql": findPatternHits,
};

/** Every file below `dir`, by its path with forward slashes, and what the scan found in each. */
export function scanEvalFiles(dir: string): { files: string[]; hits: Record<string, string[]> } {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => !statSync(join(dir, name)).isDirectory())
    .map((name) => name.replaceAll("\\", "/"))
    .sort();
  const hits: Record<string, string[]> = {};
  for (const file of files) {
    const scan = SCAN_BY_EXTENSION[extname(file).toLowerCase()];
    const found = scan === undefined ? ["a file type the scan cannot read"] : scan(readFileSync(join(dir, file), "utf8"));
    if (found.length > 0) hits[file] = found;
  }
  return { files, hits };
}

export function adversarialClassesPresent(cases: readonly EvalCase[]): Set<string> {
  const found = new Set<string>();
  for (const item of cases) {
    if (item.adversarialClass !== null) found.add(item.adversarialClass);
  }
  return found;
}

export const REQUIRED_ADVERSARIAL = AdversarialClass.options;
