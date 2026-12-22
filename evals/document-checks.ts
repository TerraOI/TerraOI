import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { maxDataClass } from "@/contracts/data-class";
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
 */

const EVALS_DIR = fileURLToPath(new URL(".", import.meta.url));

interface Locator {
  id: string;
  /** As the draft writes it, e.g. `page:12 section:3.2.1`. */
  text: string;
  page?: number;
  section?: string;
  /** What `mapXlsxCellsToArtifacts` stores for the cell. */
  table?: string;
}

const LOCATOR =
  /(SYNTH-[A-Z0-9-]*[A-Z0-9])|page:(\d+) section:([\w.-]*\w)|sheet:'([^']+)'!([A-Z]+\d+) under header '([^']+)'|form_field:'[^']+'/g;

/** The locators in one `expectedSource`; each belongs to the last fixture id named before it. */
function locatorsOf(caseFile: EvalCase): Locator[] {
  const found: Locator[] = [];
  let id = "";
  for (const [text, fixture, page, section, sheet, cell, header] of caseFile.expectedSource.matchAll(LOCATOR)) {
    if (fixture !== undefined) id = fixture;
    else if (page !== undefined) found.push({ id, text, page: Number(page), section });
    else if (sheet !== undefined) found.push({ id, text, table: `${sheet}!${cell} under header ${header}` });
    else found.push({ id, text });
  }
  const written = caseFile.expectedSource.match(/\b(page|sheet|form_field):/g)?.length ?? 0;
  if (found.length !== written) throw new Error(`${caseFile.caseId}: read ${found.length} of ${written} locators`);
  return found;
}

const words = (text: string): string => text.replace(/\s+/g, " ").trim();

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

interface Processed {
  chunks: readonly Chunk[];
  cells: Map<string, string>;
}

async function runPipeline(doc: SyntheticDocument): Promise<Processed> {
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
  };
}

/**
 * The passage a reader finds at the locator, all of it inside one chunk; undefined when there is none.
 * A page is read from the chunk's own locator. A cell is read from the extraction artifact, and its text
 * must be in a chunk: the chunker packs small cells together, and such a chunk carries no cell locator.
 */
function resolve({ chunks, cells }: Processed, { page, section, table }: Locator): string | undefined {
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
  /** `<fixture id> <locator>` of every citation-required draft, and what its passage must say. */
  passages: Record<string, readonly string[]>;
  /** `<case id> <fixture id> <locator>` that no document can satisfy, and why. */
  gaps: Record<string, string>;
  /** Text a document must not hold, because a draft expects the corpus to be silent about it. */
  absent: Record<string, readonly string[]>;
}

export function checkSyntheticDocuments(expertKey: string, { passages, gaps, absent }: DocumentExpectations): void {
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
    it("every fixture a citation-required draft names has a document, unless each of its locators is a listed gap", () => {
      const missing = citing.flatMap((draft) =>
        draft.expectedFixtures.filter((id) => {
          const own = locatorsOf(draft).filter((locator) => locator.id === id);
          return !byId.has(id) && !(own.length > 0 && own.every((locator) => gapKey(draft, locator) in gaps));
        }),
      );
      expect(missing).toEqual([]);
    });

    it("every locator of every draft that points into these documents resolves, and a listed gap does not", async () => {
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
      expect(Object.keys(passages).sort()).toEqual([...cited.keys()].sort());
      for (const [key, locator] of cited) {
        const passage = resolve(await (processed.get(locator.id) as Promise<Processed>), locator);
        for (const needed of passages[key] ?? []) expect(passage, key).toContain(needed);
      }
    });

    it("a document is silent where a draft expects silence", async () => {
      for (const [id, terms] of Object.entries(absent)) {
        const text = (await (processed.get(id) as Promise<Processed>)).chunks.map((c) => words(c.text)).join(" ").toLowerCase();
        for (const term of terms) expect(text, id).not.toContain(term);
      }
    });

    it("each document's class and project are the ones its citing drafts state", () => {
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

    it("no document names a client, or shares 12 words in a row with a draft (ADR-0018 refuses such a binding)", async () => {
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
      await expect(manifestJson(documents)).toMatchFileSnapshot(join(folder, "manifest.json"));
    });
  });
}
