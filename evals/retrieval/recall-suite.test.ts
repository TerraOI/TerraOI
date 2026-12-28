import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { buildSuite, loadCorpus } from "./recall-suite";

const SUITE = fileURLToPath(new URL("../../supabase/tests/database/206_recall_baseline.test.sql", import.meta.url));
const TEMPLATE = readFileSync(new URL("./recall-suite.template.sql", import.meta.url), "utf8");

describe("the generated recall suite (T-114)", () => {
  it("asks only questions whose expected passages are in the corpus", async () => {
    const { documents, questions } = await loadCorpus();
    const passages = new Set(documents.flatMap((d) => d.passages.map((_, i) => `${d.name}#${i}`)));
    expect(questions.filter((q) => q.expected.length === 0 || q.expected.some((e) => !passages.has(e)))).toEqual([]);
    expect(new Set(questions.map((q) => q.service))).toEqual(new Set(["uav-compliance", "gpr"]));
  });

  // Refresh after a change to a document, a draft, the chunker or the template:
  // `pnpm vitest run evals/retrieval/recall-suite.test.ts -u`.
  it("the committed suite is what the documents, the drafts and the template build", async () => {
    // Checked first: outside CI, Vitest would write a missing snapshot and pass. Restore it from git.
    expect(existsSync(SUITE), `${SUITE} is missing`).toBe(true);
    await expect(buildSuite(TEMPLATE, await loadCorpus())).toMatchFileSnapshot(SUITE);
  });

  it("refuses a template without its markers", () => {
    expect(() => buildSuite("select 1;", { documents: [], questions: [] })).toThrow("@documents");
  });
});
