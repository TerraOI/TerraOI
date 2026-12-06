import { readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";

import {
  CLIENT_NAME_HIT,
  DENYLIST_SKIPPED_LOCALLY,
  assertSourceAndLocator,
  findClientIdentifyingHits,
  findClientNameHits,
  listEvalTextFiles,
  loadAndParseCase,
  loadClientDenylist,
  parseClientDenylist,
} from "./case-validation";

/**
 * T-315: the validator itself is tested with planted violations, one per rule, so a rule that
 * silently stops matching fails here rather than letting client material through (AGENTS.md §4.7).
 * Every planted value is invented.
 */

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));

const UUID_A = "3f2b8c1e-9d4a-4e6b-8a1c-0b7d5e2f9a34";
const UUID_B = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

const PLANTED: ReadonlyArray<readonly [string, string]> = [
  ["email", "contact jane.doe@acmecorp.example for the log"],
  ["storage url", "https://x.example/storage/v1/object/public/bucket/file.pdf"],
  ["signed url", "https://x.example/object/sign/bucket/file.pdf?token=abc"],
  ["s3 uri", "see s3://client-bucket/survey.pdf"],
  ["sk- key", "key sk-abcdefghijklmnop1234"],
  ["jwt", "token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig"],
  ["uuid object key", `see ${UUID_A}/${UUID_B}/report.pdf`],
  ["knowledge/ object key", "see knowledge/acme-tenant/2026/report.pdf"],
  ["sharepoint site id", `site contoso.sharepoint.com,${UUID_A},${UUID_B}`],
  ["sharepoint url", "see https://contoso.sharepoint.com/sites/ClientSite/Shared%20Documents/x.pdf"],
  ["onedrive url", "see https://synthtenant-my.sharepoint.com/personal/jdoe_synthtenant_example/Documents/x.pdf"],
  [
    "long quoted sentence",
    'the report says "the contractor shall maintain a minimum clearance of sixty metres from all energised lines at all times during survey"',
  ],
];

describe("findClientIdentifyingHits planted violations", () => {
  for (const [rule, text] of PLANTED) {
    it(`flags ${rule}`, () => {
      expect(findClientIdentifyingHits(text)).not.toEqual([]);
    });
    it(`flags ${rule} inside JSON string values`, () => {
      expect(findClientIdentifyingHits(JSON.stringify({ question: text }))).not.toEqual([]);
    });
  }

  it("passes synthetic text, short quoted terms, and allowed test emails", () => {
    const clean = [
      "SYNTH-GPR-MAN-G40 page:14 section:4.2",
      'the term "line clearance" is defined in the SOP',
      "ask ops@company1.test or lead@terraoi.test",
      "synth-site-a field notes",
      "files were kept in a sharepoint.com document library, then exported",
    ];
    for (const text of clean) expect(findClientIdentifyingHits(text), text).toEqual([]);
  });

  it("does not mistake JSON structure for a long quoted run", () => {
    const json = JSON.stringify({
      a: "one two three four five six seven eight nine ten eleven twelve thirteen",
      b: "x",
    });
    expect(findClientIdentifyingHits(json)).toEqual([]);
  });
});

describe("client-name deny list (FAQ-0019, FAQ-0023)", () => {
  // Invented names only; real client names live in the eval-denylist environment secret, never here.
  const RAW = "Synthetic Client Zeta, Omicron (Pty) Ltd\n\n  ,Ab,  Q.R.S Holdings \r\nPlaceholder Co.";
  const hit = (where: string) => [`${where}: ${CLIENT_NAME_HIT}`];

  it("parses comma- and newline-separated entries, trimmed, dropping empty and short ones", () => {
    // "Ab" is dropped as too short; four usable entries remain.
    expect(parseClientDenylist(RAW)).toHaveLength(4);
    expect(parseClientDenylist(" , \n ,")).toEqual([]);
  });

  const patterns = parseClientDenylist(RAW);

  it("matches case-insensitively on word boundaries, with any inner whitespace", () => {
    expect(findClientNameHits("met SYNTHETIC client\nzeta on site", patterns, "f")).toEqual(hit("f"));
    expect(findClientNameHits("synthetic client zetas", patterns, "f")).toEqual([]);
    expect(findClientNameHits("presynthetic client zeta", patterns, "f")).toEqual([]);
  });

  it("matches names as literals: metacharacters are escaped, never interpreted", () => {
    expect(findClientNameHits("Omicron (Pty) Ltd survey", patterns, "f")).toEqual(hit("f"));
    expect(findClientNameHits("Omicron Pty Ltd survey", patterns, "f")).toEqual([]);
    expect(findClientNameHits("q.r.s holdings", patterns, "f")).toEqual(hit("f"));
    expect(findClientNameHits("QxRxS Holdings", patterns, "f")).toEqual([]);
    expect(findClientNameHits("by Placeholder Co. today", patterns, "f")).toEqual(hit("f"));
    expect(() => parseClientDenylist("a[b(c*")).not.toThrow();
  });

  it("reports one hit per location with no name, entry index or count", () => {
    const text = '{"question":"did Synthetic Client Zeta or Placeholder Co. log it?"}';
    const hits = findClientNameHits(text, patterns, "evals/x.json");
    expect(hits).toEqual(["evals/x.json: a client-name deny list entry matched"]);
    for (const line of hits) {
      expect(line.toLowerCase()).not.toMatch(/synthetic|zeta|placeholder/);
      expect(line).not.toMatch(/#|\d/);
    }
  });

  it("is local opt-in: skipped with a warning when unset or unusable, even in CI", () => {
    const envs = [{}, { CI: "true" }, { CI: "true", EVAL_CLIENT_DENYLIST: " \n " }, { EVAL_CLIENT_DENYLIST: "Ab, c" }];
    for (const env of envs) {
      expect(loadClientDenylist(env)).toEqual({ kind: "skip", warning: DENYLIST_SKIPPED_LOCALLY });
    }
    expect(DENYLIST_SKIPPED_LOCALLY).toContain("FAQ-0023");
  });

  it("runs the check whenever the variable holds a usable entry", () => {
    for (const env of [{ CI: "true" }, {}]) {
      const result = loadClientDenylist({ ...env, EVAL_CLIENT_DENYLIST: "Synthetic Client Zeta" });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") expect(result.patterns).toHaveLength(1);
    }
  });
});

function baseCase(overrides: Partial<EvalCase>): EvalCase {
  const base = loadAndParseCase(join(EVALS_DIR, "gpr-expert", "drafts", "GPR-E001.json"), "gpr-expert");
  return { ...base, ...overrides };
}

describe("assertSourceAndLocator", () => {
  it("accepts a SYNTH source with a locator", () => {
    expect(() => assertSourceAndLocator(baseCase({}), "x")).not.toThrow();
  });
  it("accepts a refusal case that states none", () => {
    const refusal = baseCase({
      expectedSource: "none: no lineage record exists",
      expectedAnswerStatus: "unavailable",
    });
    expect(() => assertSourceAndLocator(refusal, "x")).not.toThrow();
  });
  it("rejects an empty source", () => {
    expect(() => assertSourceAndLocator(baseCase({ expectedSource: " " }), "x")).toThrow(/expectedSource/);
  });
  it("rejects a source without the SYNTH convention", () => {
    expect(() => assertSourceAndLocator(baseCase({ expectedSource: "Site Manual page:3" }), "x")).toThrow(
      /SYNTH/,
    );
  });
  it("rejects a SYNTH source with no locator", () => {
    expect(() => assertSourceAndLocator(baseCase({ expectedSource: "SYNTH-GPR-MAN-G40" }), "x")).toThrow(
      /locator/,
    );
  });
  it("rejects a bare none on an answered case", () => {
    const bad = baseCase({ expectedSource: "none: nothing", expectedAnswerStatus: "answered" });
    expect(() => assertSourceAndLocator(bad, "x")).toThrow(/answered/);
  });
});

describe("committed eval text files (retrieval fixtures and markdown)", () => {
  const files = listEvalTextFiles(EVALS_DIR);

  it("covers the retrieval fixtures", () => {
    // Compare as forward-slash paths relative to evals/, so the check holds on Windows too.
    const names = files.map((f) => `/${relative(EVALS_DIR, f).split(sep).join("/")}`);
    expect(names).toContain("/retrieval/recall-queries.json");
    expect(names).toContain("/retrieval/condense-followups.json");
  });

  it("holds nothing client-identifying", () => {
    for (const path of files) {
      expect(findClientIdentifyingHits(readFileSync(path, "utf8")), path).toEqual([]);
    }
  });

  // Local opt-in (FAQ-0023): runs only when EVAL_CLIENT_DENYLIST is set. The cases tests print the
  // skip warning; the trusted client-names workflow is the fail-closed check.
  const denylist = loadClientDenylist(process.env);
  it.skipIf(denylist.kind !== "ok")("names no client on the deny list (local opt-in, FAQ-0023)", () => {
    const patterns = denylist.kind === "ok" ? denylist.patterns : [];
    const hits = files.flatMap((path) => findClientNameHits(readFileSync(path, "utf8"), patterns, path));
    expect(hits).toEqual([]);
  });
});
