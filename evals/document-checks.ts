import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { type DataClass, maxDataClass } from "@/contracts/data-class";
import type { EvalCase } from "@/contracts/eval-case";
import { IngestionJobPayload } from "@/contracts/ingestion-job";
import type { Chunk } from "@/platform/knowledge/chunker";
import { MAX_UPLOAD_BYTES, verifyCapturedObject } from "@/platform/knowledge/object-validator";

import { createCloudExtractor } from "../workers/cloud-extractor";
import { createDefaultIndexChunker } from "../workers/scheduled";
import { findClientIdentifyingHits, listExpertCaseFiles, loadAndParseCase } from "./case-validation";
import { BANNER, loadDocuments, manifestJson, type SyntheticDocument } from "./document-build";

/**
 * T-315: the checks both experts' synthetic documents must pass. Each document is built, validated as an
 * upload, extracted and chunked by the production code (`workers/`), and every locator of every draft is
 * then looked up in what came out, never in the Markdown source.
 *
 * The passage check is "contains these whole words, values and units". It does not prove that a passage
 * supports an answer, or that nothing else on the page contradicts it: that takes a person reading the
 * draft beside the text.
 */

const EVALS_DIR = fileURLToPath(new URL(".", import.meta.url));

export interface Locator {
  id: string;
  /** As the draft writes it, e.g. `page:12 section:3.2.1`. */
  text: string;
  page?: number;
  section?: string;
  /** What `mapXlsxCellsToArtifacts` stores for the cell. */
  table?: string;
  /** The draft relies on the recorded confidence of a scan, not only on the words. */
  scanned: boolean;
}

const LOCATOR =
  /(SYNTH-[A-Z0-9-]*[A-Z0-9])|page:(\d+) section:([\w.-]*\w)|sheet:'([^']+)'!([A-Z]+\d+) under header '([^']+)'|form_field:'[^']+'/g;

/** The locators in one `expectedSource`; each belongs to the last fixture id named before it. */
export function locatorsOf(caseFile: EvalCase): Locator[] {
  const found: Locator[] = [];
  let id = "";
  const source = caseFile.expectedSource;
  for (const match of source.matchAll(LOCATOR)) {
    const [text, fixture, page, section, sheet, cell, header] = match;
    const scanned = source.startsWith(" (scanned", match.index + text.length);
    if (fixture !== undefined) id = fixture;
    else if (page !== undefined) found.push({ id, text, scanned, page: Number(page), section });
    else if (sheet !== undefined) found.push({ id, text, scanned, table: `${sheet}!${cell} under header ${header}` });
    else found.push({ id, text, scanned });
  }
  const written = source.match(/\b(page|sheet|form_field):/g)?.length ?? 0;
  if (found.length !== written) throw new Error(`${caseFile.caseId}: read ${found.length} of ${written} locators`);
  return found;
}

export const words = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Holds the phrase as whole words: "0.24 m" is not found in "0.24 mm", "0.24 m/s", "0.24 m²", "0.24 m·s",
 * "10.24 m" or "-0.24 m", nor "240 m" in "1,240 m". A sign, unit or digit group set off by a space is not seen.
 */
export function says(passage: string, phrase: string): boolean {
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = String.raw`(?<![\p{L}\p{N}_.\-\u2212\u2013\u00b1]|\d,)`;
  const after = String.raw`(?![\p{L}\p{N}_/^*\u00b7\u22c5\u00d7\u207b]|[.,\-\u2212\u2013]\d)`;
  return new RegExp(before + literal + after, "u").test(passage);
}

/** The extractor sniffs the bytes and reads nothing from its payload; the ids are made up. */
const PAYLOAD = IngestionJobPayload.parse({
  jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  organisationId: "11111111-1111-4111-8111-111111111111",
  sourceVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  stage: "extract",
  executor: "cloud_worker",
  dataClass: "internal",
  parserGeneration: "p1",
  indexGeneration: 1,
  attempt: 1,
  issuedAt: "2026-12-22T00:00:00.000Z",
});

export interface Processed {
  chunks: readonly Chunk[];
  cells: Map<string, string>;
  /** Pages whose extraction recorded a confidence, as OCR does and a digital text layer does not. */
  scannedPages: Set<unknown>;
}

export async function runPipeline(doc: SyntheticDocument): Promise<Processed> {
  const extracted = await createCloudExtractor().extract({ payload: PAYLOAD, bytes: doc.bytes });
  if (extracted.outcome !== "extracted") throw new Error(`${doc.id}: ${JSON.stringify(extracted)}`);
  const { artifacts } = extracted;
  const chunks = await createDefaultIndexChunker().chunk({
    sourceVersionId: doc.id,
    parserGeneration: "synthetic-check",
    dataClass: doc.dataClass,
    artifacts,
  });
  return {
    chunks,
    cells: new Map(artifacts.map((a) => [String(a.locator?.table), a.bodyText])),
    scannedPages: new Set(artifacts.filter((a) => a.confidence !== undefined).map((a) => a.locator?.page)),
  };
}

/**
 * The passage a reader finds at the locator, all of it inside one chunk; undefined when there is none.
 * A page is read from the chunk's own locator. A cell is read from the extraction artifact, and its text
 * must be in a chunk: the chunker packs small cells together, and such a chunk carries no cell locator.
 */
export function resolve({ chunks, cells, scannedPages }: Processed, { page, section, table, scanned }: Locator): string | undefined {
  if (scanned && !scannedPages.has(page)) return undefined;
  if (table !== undefined) {
    const value = cells.get(table);
    return value !== undefined && chunks.some((chunk) => chunk.text.includes(value)) ? value : undefined;
  }
  if (page === undefined || section === undefined) return undefined;
  const numbered = /^\d/.test(section);
  for (const chunk of chunks) {
    if (chunk.page !== page) continue;
    const lines = chunk.text.split("\n");
    const start = lines.findIndex((line) =>
      numbered ? line.startsWith(`${section} `) : line.toLowerCase() === section.replaceAll("-", " "),
    );
    if (start < 0) continue;
    const length = lines.slice(start + 1).findIndex((line) => /^\d+(\.\d+)* [A-Z]/.test(line));
    return words(lines.slice(start, length < 0 ? undefined : start + 1 + length).join(" "));
  }
  return undefined;
}

export interface DocumentExpectations {
  /** The class and project of each document: stated here, so that changing one in a source fails. */
  documents: Record<string, readonly [DataClass, string | null]>;
  /** Every fixture a draft of this expert names that has no document in this folder, and why. */
  noDocument: Record<string, string>;
  /**
   * `<fixture id> <locator>` and what its passage must say. Every one a citation-required draft cites is
   * required; one that only another draft names may be added.
   */
  passages: Record<string, readonly string[]>;
  /** `<case id> <fixture id> <locator>` that does not resolve, and why. */
  gaps: Record<string, string>;
  /** Text a document must not hold, because a draft expects the corpus to be silent about it. */
  absent: Record<string, readonly string[]>;
}

export function checkSyntheticDocuments(expertKey: string, expected: DocumentExpectations): void {
  const { passages, noDocument, gaps, absent } = expected;
  const casesOf = (expert: string): EvalCase[] =>
    listExpertCaseFiles(join(EVALS_DIR, expert))
      .filter((path) => /[\\/]drafts[\\/]/.test(path))
      .map((path) => loadAndParseCase(path, expert));
  const drafts = casesOf(expertKey);
  const citing = drafts.filter((draft) => draft.citationRequired);
  const folder = join(EVALS_DIR, expertKey, "documents");
  const documents = loadDocuments(folder);
  const byId = new Map(documents.map((doc) => [doc.id, doc]));
  const processed = new Map(documents.map((doc) => [doc.id, runPipeline(doc)]));
  const gapKey = (draft: EvalCase, locator: Locator): string => `${draft.caseId} ${locator.id} ${locator.text}`;

  describe(`evals/${expertKey}/documents (T-315)`, () => {
    it("every fixture any draft names has a document, or is listed as having none", () => {
      const named = drafts.flatMap((draft) => [...draft.expectedFixtures, ...locatorsOf(draft).map((l) => l.id)]);
      const missing = [...new Set(named)].filter((id) => !byId.has(id));
      expect(missing.sort()).toEqual(Object.keys(noDocument).sort());
    });

    it("every locator into these documents, and every one that must be cited, resolves or is a listed gap", async () => {
      const unresolved: string[] = [];
      for (const draft of drafts) {
        for (const locator of locatorsOf(draft)) {
          const result = processed.get(locator.id);
          if (result === undefined && !draft.citationRequired) continue;
          if (result === undefined || resolve(await result, locator) === undefined) unresolved.push(gapKey(draft, locator));
        }
      }
      expect(unresolved.sort()).toEqual(Object.keys(gaps).sort());
    });

    it("each cited passage says what its drafts' answer points need", async () => {
      const cited = new Map<string, Locator>();
      for (const draft of citing) {
        for (const locator of locatorsOf(draft)) {
          if (!(gapKey(draft, locator) in gaps)) cited.set(`${locator.id} ${locator.text}`, locator);
        }
      }
      expect([...cited.keys()].filter((key) => !(passages[key]?.length))).toEqual([]);
      const all = new Map(drafts.flatMap(locatorsOf).map((locator) => [`${locator.id} ${locator.text}`, locator]));
      for (const [key, needed] of Object.entries(passages)) {
        const locator = all.get(key);
        const result = locator && processed.get(locator.id);
        const passage = result && resolve(await result, locator);
        for (const phrase of needed) expect(says(passage ?? "", phrase), `${key} must say '${phrase}', and says '${passage}'`).toBe(true);
      }
    });

    it("a document is silent where a draft expects silence", async () => {
      for (const [id, terms] of Object.entries(absent)) {
        const text = (await (processed.get(id) as Promise<Processed>)).chunks.map((c) => words(c.text)).join(" ").toLowerCase();
        for (const term of terms) expect(text, id).not.toContain(term);
      }
    });

    it("each document has its stated class and project, and they fit the drafts that cite it", () => {
      expect(Object.fromEntries(documents.map((doc) => [doc.id, [doc.dataClass, doc.project]]))).toEqual(expected.documents);
      for (const draft of citing) {
        const cited = draft.expectedFixtures.flatMap((id) => byId.get(id) ?? []);
        if (cited.length < draft.expectedFixtures.length) continue;
        expect(maxDataClass(cited.map((doc) => doc.dataClass)), draft.caseId).toBe(draft.dataClass);
        for (const { project } of cited) expect([null, draft.projectScope], draft.caseId).toContain(project);
      }
    });

    it("capture accepts every file, and every page or sheet carries the synthetic banner", async () => {
      for (const doc of documents) {
        const verified = await verifyCapturedObject({
          read: { status: "ok", bytes: doc.bytes },
          maxBytes: MAX_UPLOAD_BYTES,
          expectedSha256: createHash("sha256").update(doc.bytes).digest("hex"),
        });
        expect(verified, doc.id).toMatchObject({ ok: true, mediaType: doc.mediaType, notes: [] });
        const { chunks } = await (processed.get(doc.id) as Promise<Processed>);
        const banners = chunks.map((chunk) => chunk.text).join("\n").split(BANNER).length - 1;
        expect(banners, doc.id).toBe(doc.parts);
      }
    });

    // Not a client-name check: the name list is an owner-held CI secret that does not exist yet (FAQ-0019, #333).
    it("no document holds an email address, storage path or key, or shares 12 words in a row with a draft (ADR-0018 refuses such a binding)", async () => {
      const tokens = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
      const runs = (list: string[]): string[] => list.slice(11).map((_, i) => list.slice(i, i + 12).join(" "));
      const inDrafts = new Set(
        [...casesOf("uav-expert"), ...casesOf("gpr-expert")].flatMap((c) =>
          [c.question, c.expectedSource, ...c.expectedAnswerPoints, ...c.forbiddenClaims].flatMap((t) => runs(tokens(t))),
        ),
      );
      for (const doc of documents) {
        const source = readFileSync(join(folder, `${doc.id}.md`), "utf8");
        expect(findClientIdentifyingHits(source), doc.id).toEqual([]);
        for (const { text } of (await (processed.get(doc.id) as Promise<Processed>)).chunks) {
          expect(runs(tokens(text)).filter((run) => inDrafts.has(run)), doc.id).toEqual([]);
        }
      }
    });

    // Refresh after editing a document: `pnpm vitest run evals/<expert>/documents.test.ts -u`.
    it("manifest.json matches the files these sources build", async () => {
      // Checked first: outside CI, Vitest would write a missing snapshot and pass. Restore it from git.
      const manifest = join(folder, "manifest.json");
      expect(existsSync(manifest), `${manifest} is missing`).toBe(true);
      await expect(manifestJson(documents)).toMatchFileSnapshot(manifest);
    });
  });
}
