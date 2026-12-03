import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { AdversarialClass, CaseType, EvalCase } from "@/contracts/eval-case";

/**
 * Shared validators for T-315 `evals/<expert>/cases.test.ts` (plan §14.1, AGENTS.md §4.7).
 * No client document text, object keys, or non-synthetic identifiers may pass.
 */

const SYNTH_FIXTURE = /^SYNTH-[A-Z0-9-]+$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** `SYNTH-<ID> <locator>` where the locator is one of the forms the committed cases use. */
const SYNTH_SOURCE_WITH_LOCATOR = /^SYNTH-[A-Z0-9-]+ (?:page|section|form_field|sheet):/;

/** Patterns that indicate client-identifying or secret material in a committed case file. */
const CLIENT_IDENTIFYING: readonly RegExp[] = [
  /\b[A-Z0-9._%+-]+@(?!company[12]\.test\b|terraoi\.test\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/i,
  /storage\/v1\//i,
  /\/object\/sign\//i,
  /\bs3:\/\//i,
  /\bsk-[a-zA-Z0-9]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\./, // JWT-shaped
  // Storage object keys: `<uuid>/<uuid>/...` paths and `knowledge/<tenant>/...` keys.
  new RegExp(`\\b${UUID}/${UUID}\\b`, "i"),
  /\bknowledge\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+/,
  // SharePoint site ids (Graph form `host,<uuid>,<uuid>`) and tenant URLs (SHAREPOINT_SITE_ID).
  new RegExp(`\\b[a-z0-9-]+\\.sharepoint\\.com,${UUID},${UUID}`, "i"),
  /\b[a-z0-9-]+\.sharepoint\.com\/(?:sites|teams|:)/i,
];

/** A double-quoted run longer than this is a verbatim-looking sentence; committed cases quote far less. */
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
  return parsed;
}

export function assertSourceAndLocator(caseFile: EvalCase, path: string): void {
  const source = caseFile.expectedSource.trim();
  if (source.length === 0) {
    throw new Error(`${path}: expectedSource must name a source/locator`);
  }
  if (/^none\b/.test(source)) {
    // Refusal / unavailable cases have no source to cite; an answered case must.
    if (caseFile.expectedAnswerStatus === "answered") {
      throw new Error(`${path}: an answered case cannot state expectedSource 'none'`);
    }
  } else if (!source.startsWith("SYNTH-")) {
    throw new Error(`${path}: expectedSource must start with a SYNTH-… fixture id (AGENTS.md §4.7)`);
  } else if (!SYNTH_SOURCE_WITH_LOCATOR.test(source)) {
    throw new Error(
      `${path}: expectedSource needs a locator (page:, section:, form_field: or sheet:) after the fixture id`,
    );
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

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

/** JSON text is checked per decoded string value so JSON's own quotes never pair into a "sentence". */
function textSegments(text: string): string[] {
  try {
    const out: string[] = [];
    collectStrings(JSON.parse(text), out);
    return out;
  } catch {
    return [text];
  }
}

export function findClientIdentifyingHits(text: string): string[] {
  const hits: string[] = [];
  for (const pattern of CLIENT_IDENTIFYING) {
    const match = text.match(pattern);
    if (match) hits.push(match[0]);
  }
  for (const segment of textSegments(text)) {
    for (const run of segment.matchAll(QUOTED_RUN)) {
      if (run[1]!.trim().split(/\s+/).length > MAX_QUOTED_WORDS) hits.push(run[0]);
    }
  }
  return hits;
}

/** Eval markdown and retrieval fixtures (`evals/retrieval/*.json`), which the per-expert case scan skips. */
export function listEvalTextFiles(evalsDir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(evalsDir)) {
    if (name.endsWith(".md")) out.push(join(evalsDir, name));
  }
  const retrieval = join(evalsDir, "retrieval");
  for (const name of readdirSync(retrieval)) {
    if (name.endsWith(".json")) out.push(join(retrieval, name));
  }
  return out.sort();
}

export function adversarialClassesPresent(cases: readonly EvalCase[]): Set<string> {
  const found = new Set<string>();
  for (const item of cases) {
    if (item.adversarialClass !== null) found.add(item.adversarialClass);
  }
  return found;
}

export const REQUIRED_ADVERSARIAL = AdversarialClass.options;
