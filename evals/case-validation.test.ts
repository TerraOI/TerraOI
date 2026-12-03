import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";

import {
  DENYLIST_MISSING_IN_CI,
  DENYLIST_SKIPPED_LOCALLY,
  DENYLIST_UNUSABLE_IN_CI,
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

describe("client-name deny list (FAQ-0019)", () => {
  // Invented names only; real client names live in the EVAL_CLIENT_DENYLIST secret, never here.
  const RAW = "Synthetic Client Zeta, Omicron (Pty) Ltd\n\n  ,Ab,  Q.R.S Holdings \r\nPlaceholder Co.";

  it("parses comma- and newline-separated entries, trimmed, dropping empty and short ones", () => {
    const { entries, droppedShort } = parseClientDenylist(RAW);
    // "Ab" is entry #3 of the non-empty list and is dropped; numbering keeps the owner's count.
    expect(entries.map((e) => e.number)).toEqual([1, 2, 4, 5]);
    expect(droppedShort).toBe(1);
    expect(parseClientDenylist(" , \n ,").entries).toEqual([]);
  });

  const { entries } = parseClientDenylist(RAW);

  it("matches case-insensitively on word boundaries, with any inner whitespace", () => {
    expect(findClientNameHits("met SYNTHETIC client\nzeta on site", entries, "f")).toEqual([
      "f: client-name deny list entry #1 matched",
    ]);
    expect(findClientNameHits("synthetic client zetas", entries, "f")).toEqual([]);
    expect(findClientNameHits("presynthetic client zeta", entries, "f")).toEqual([]);
  });

  it("matches names as literals: metacharacters are escaped, never interpreted", () => {
    expect(findClientNameHits("Omicron (Pty) Ltd survey", entries, "f")).toEqual([
      "f: client-name deny list entry #2 matched",
    ]);
    expect(findClientNameHits("Omicron Pty Ltd survey", entries, "f")).toEqual([]);
    expect(findClientNameHits("q.r.s holdings", entries, "f")).toEqual(["f: client-name deny list entry #4 matched"]);
    expect(findClientNameHits("QxRxS Holdings", entries, "f")).toEqual([]);
    expect(findClientNameHits("by Placeholder Co. today", entries, "f")).toEqual([
      "f: client-name deny list entry #5 matched",
    ]);
    expect(() => parseClientDenylist("a[b(c*")).not.toThrow();
  });

  it("never puts the matched name in the hit message", () => {
    const hits = findClientNameHits('{"question":"what did Synthetic Client Zeta log?"}', entries, "evals/x.json");
    expect(hits).toEqual(["evals/x.json: client-name deny list entry #1 matched"]);
    for (const hit of hits) {
      expect(hit.toLowerCase()).not.toContain("synthetic");
      expect(hit.toLowerCase()).not.toContain("zeta");
    }
  });

  it("fails closed in CI when the secret is missing, empty or unusable", () => {
    expect(loadClientDenylist({ CI: "true" })).toEqual({ kind: "missing", message: DENYLIST_MISSING_IN_CI });
    expect(loadClientDenylist({ CI: "1", EVAL_CLIENT_DENYLIST: " \n " })).toEqual({
      kind: "missing",
      message: DENYLIST_MISSING_IN_CI,
    });
    expect(loadClientDenylist({ CI: "true", EVAL_CLIENT_DENYLIST: "Ab, c" })).toEqual({
      kind: "missing",
      message: DENYLIST_UNUSABLE_IN_CI,
    });
    expect(DENYLIST_MISSING_IN_CI).toContain(
      "EVAL_CLIENT_DENYLIST secret is not set: add it in the repository's Actions secrets",
    );
  });

  it("skips with a warning locally (no CI, or CI=false)", () => {
    expect(loadClientDenylist({})).toEqual({ kind: "skip", warning: DENYLIST_SKIPPED_LOCALLY });
    expect(loadClientDenylist({ CI: "false" })).toEqual({ kind: "skip", warning: DENYLIST_SKIPPED_LOCALLY });
  });

  it("uses the list whenever it is set, in CI or not", () => {
    for (const env of [{ CI: "true" }, {}]) {
      const result = loadClientDenylist({ ...env, EVAL_CLIENT_DENYLIST: "Synthetic Client Zeta" });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") expect(result.entries.map((e) => e.number)).toEqual([1]);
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
    const names = files.map((f) => f.replace(EVALS_DIR, ""));
    expect(names).toContain("/retrieval/recall-queries.json");
    expect(names).toContain("/retrieval/condense-followups.json");
  });

  it("holds nothing client-identifying", () => {
    for (const path of files) {
      expect(findClientIdentifyingHits(readFileSync(path, "utf8")), path).toEqual([]);
    }
  });

  // The cases tests fail closed or warn when the secret is absent (FAQ-0019); here the name check
  // simply runs whenever the list is available.
  const denylist = loadClientDenylist(process.env);
  it.skipIf(denylist.kind !== "ok")("names no client on the deny list (FAQ-0019)", () => {
    const entries = denylist.kind === "ok" ? denylist.entries : [];
    const hits = files.flatMap((path) => findClientNameHits(readFileSync(path, "utf8"), entries, path));
    expect(hits).toEqual([]);
  });
});
