import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { EvalCase } from "@/contracts/eval-case";

import { listExpertCaseFiles, loadAndParseCase } from "../case-validation";
import { loadDocuments } from "../document-build";
import { locatorsOf, type Processed, resolve, runPipeline, words } from "../document-checks";

/**
 * T-114: writes the pgTAP suite that measures Recall@10 of the word search (plan §8.3).
 *
 * The passages are what the production extractor and chunker make of the synthetic documents. The questions
 * are the answerable drafts whose every cited place is in those documents. The suite is generated because
 * the database job runs SQL only; `recall-suite.test.ts` fails when the committed file is out of date.
 */

const EVALS_DIR = fileURLToPath(new URL("..", import.meta.url));

/** The service whose collections each expert searches. */
const SERVICES = { "uav-expert": "uav-compliance", "gpr-expert": "gpr" } as const;

interface Corpus {
  documents: { name: string; service: string; dataClass: string; project: string | null; passages: string[] }[];
  questions: { caseId: string; service: string; question: string; expected: string[] }[];
}

/** The passages that hold the cited places, or undefined when one of them is not in the documents. */
function expectedPassages(draft: EvalCase, processed: ReadonlyMap<string, Processed>): string[] | undefined {
  const found = new Set<string>();
  for (const locator of locatorsOf(draft)) {
    const document = processed.get(locator.id);
    const passage = document && resolve(document, locator);
    if (!document || passage === undefined) return undefined;
    const index = document.chunks.findIndex((chunk) =>
      locator.table === undefined
        ? chunk.page === locator.page && words(chunk.text).includes(passage)
        : chunk.text.includes(passage),
    );
    if (index < 0) return undefined;
    found.add(`${locator.id}#${index}`);
  }
  return found.size > 0 ? [...found] : undefined;
}

export async function loadCorpus(): Promise<Corpus> {
  const corpus: Corpus = { documents: [], questions: [] };
  for (const [expert, service] of Object.entries(SERVICES)) {
    const processed = new Map<string, Processed>();
    for (const doc of loadDocuments(join(EVALS_DIR, expert, "documents"))) {
      const result = await runPipeline(doc);
      processed.set(doc.id, result);
      corpus.documents.push({
        name: doc.id,
        service,
        dataClass: doc.dataClass,
        project: doc.project,
        passages: result.chunks.map((chunk) => chunk.text),
      });
    }
    for (const path of listExpertCaseFiles(join(EVALS_DIR, expert))) {
      const draft = loadAndParseCase(path, expert);
      if (draft.caseType !== "answerable" || !draft.citationRequired) continue;
      const expected = expectedPassages(draft, processed);
      if (expected) corpus.questions.push({ caseId: draft.caseId, service, question: draft.question, expected });
    }
  }
  return corpus;
}

const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;
const row = (...values: (string | null)[]): string => `  (${values.map((v) => (v === null ? "null" : quote(v))).join(", ")})`;

/** Fills the two marked places of the hand-written template. */
export function buildSuite(template: string, { documents, questions }: Corpus): string {
  const fill = (text: string, marker: string, rows: string[]): string => {
    if (text.split(marker).length !== 2) throw new Error(`the template must hold ${marker} once`);
    return text.replace(marker, () => rows.join(",\n"));
  };
  const withDocuments = fill(
    template,
    "-- @documents",
    documents.map((d) => row(d.name, d.service, d.dataClass, d.project, JSON.stringify(d.passages))),
  );
  return fill(
    withDocuments,
    "-- @questions",
    questions.map((q) => row(q.caseId, q.service, q.question, `{${q.expected.join(",")}}`)),
  );
}
