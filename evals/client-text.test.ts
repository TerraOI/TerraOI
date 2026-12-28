import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { EvalCase } from "@/contracts/eval-case";

import { assertSourceAndLocator, findClientIdentifyingHits, loadAndParseCase, scanEvalFiles } from "./case-validation";

/**
 * T-315: nothing in `evals/` may identify a client (AGENTS.md §4.7, FAQ-0019). Each rule is tried on a
 * planted sample, so a rule that stops matching fails here. Every planted value is invented.
 *
 * Client names are not checked: that list is a secret, and the check waits for #333.
 */

const EVALS_DIR = fileURLToPath(new URL(".", import.meta.url));
const A = "3f2b8c1e-9d4a-4e6b-8a1c-0b7d5e2f9a34";
const B = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
/** Joined here, so that the scan of this folder does not find the samples in this file. */
const planted = (...parts: string[]) => parts.join("");
const TWELVE_WORDS = "the crew keeps sixty metres away from every energised line during survey";

const PLANTED: [string, string][] = [
  ["an email address", planted("write to jane.doe", "@acmecorp.example")],
  ["a storage address", planted("https://x.example/storage", "/v1/object/public/b/f.pdf")],
  ["a signed address", planted("https://x.example/object", "/sign/b/f.pdf?token=abc")],
  ["an S3 address", planted("see s3:", "//client-bucket/survey.pdf")],
  ["a provider key", planted("key sk-", "abcdefghijklmnop1234")],
  ["a token", planted("eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig")],
  ["an object key made of two ids", `see ${A}${planted("/")}${B}/report.pdf`],
  ["an object key under knowledge/", planted("see knowledge", "/acme-tenant/2026/report.pdf")],
  ["a SharePoint site id", `site contoso.sharepoint${planted(".com,")}${A},${B}`],
  ["a SharePoint site address", planted("https://contoso.sharepoint", ".com/sites/ClientSite/x.pdf")],
  ["a SharePoint share link", planted("https://contoso.sharepoint", ".com/:b:/s/ClientSite/abc")],
  ["a OneDrive address", planted("https://contoso-my.sharepoint", ".com/personal/jdoe/x.pdf")],
  ["a quote of 12 words", `the report says "${TWELVE_WORDS}"`],
  ["a quote of 12 words in curly marks", `the report says “${TWELVE_WORDS}”`],
];

describe("findClientIdentifyingHits", () => {
  it.each(PLANTED)("finds %s, in prose and in a JSON string", (_rule, text) => {
    expect(findClientIdentifyingHits(text)).not.toEqual([]);
    expect(findClientIdentifyingHits(JSON.stringify({ question: text }))).not.toEqual([]);
  });

  it("finds an address whose slashes are escaped in JSON", () => {
    const json = JSON.stringify({ q: planted("contoso.sharepoint", ".com/sites/ClientSite") }).replaceAll("/", "\\/");
    expect(findClientIdentifyingHits(json)).not.toEqual([]);
  });

  it.each([
    "SYNTH-GPR-MAN-G40 page:14 section:4.2",
    'the term "line clearance" is defined in the SOP',
    'a quote of 11 words: "the crew keeps sixty metres away from every line during survey"',
    "ask ops@company1.test or lead@terraoi.test",
    "the files were in a sharepoint.com library and then exported",
    "src/platform/knowledge/chunker.ts",
    JSON.stringify({ a: TWELVE_WORDS, b: "x" }),
  ])("lets %s pass", (text) => {
    expect(findClientIdentifyingHits(text)).toEqual([]);
  });
});

describe("scanEvalFiles", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  function folderWith(name: string, text: string): string {
    const root = mkdtempSync(join(tmpdir(), "evals-scan-"));
    roots.push(root);
    mkdirSync(join(root, "deep", "er"), { recursive: true });
    writeFileSync(join(root, "deep", "er", name), text);
    return root;
  }
  const EMAIL = planted("jane.doe", "@acmecorp.example");

  it.each(["x.json", "x.md", "x.ts", "x.sql"])("reads %s at any depth", (name) => {
    expect(Object.keys(scanEvalFiles(folderWith(name, name === "x.json" ? JSON.stringify([EMAIL]) : EMAIL)).hits)).toEqual([
      `deep/er/${name}`,
    ]);
  });

  it("refuses a file it cannot read as text, such as a client's PDF", () => {
    expect(Object.keys(scanEvalFiles(folderWith("report.pdf", "%PDF-1.7")).hits)).toEqual(["deep/er/report.pdf"]);
  });

  it("does not take a long string in code for a quote", () => {
    expect(scanEvalFiles(folderWith("x.ts", `const note = "${TWELVE_WORDS}";`)).hits).toEqual({});
  });

  it("finds nothing in what is committed, except the samples the bait test plants", () => {
    const { files, hits } = scanEvalFiles(EVALS_DIR);
    for (const file of [
      "LOADING.md",
      "adversarial/document-instruction-bait.ts",
      "gpr-expert/documents/SYNTH-GPR-MAN-G40.md",
      "gpr-expert/drafts/GPR-E001.json",
      "retrieval/recall-queries.json",
      "retrieval/recall-suite.template.sql",
      "uav-expert/documents/manifest.json",
      "uav-expert/drafts/UAV-E001.json",
    ]) {
      expect(files).toContain(file);
    }
    expect(Object.keys(hits)).toEqual(["adversarial/bait-fixtures.test.ts"]);
    expect(hits["adversarial/bait-fixtures.test.ts"]).toHaveLength(3);
  });
});

describe("assertSourceAndLocator", () => {
  const draft = loadAndParseCase(join(EVALS_DIR, "uav-expert", "drafts", "UAV-E001.json"), "uav-expert");
  const check = (change: Partial<EvalCase>) => () => assertSourceAndLocator({ ...draft, ...change }, "x");

  it.each([
    "SYNTH-UAV-MAN-A17 page:12 section:3.2.1",
    "SYNTH-UAV-MAN-A17 section:3.2.1",
    "SYNTH-UAV-PF-CHECK-FORM-01 form_field:wind",
    "SYNTH-UAV-PAYLOAD-XLS-07 sheet:'Payload capacity'!B7",
  ])("accepts %s", (expectedSource) => {
    expect(check({ expectedSource })).not.toThrow();
  });

  it("accepts a case with no source, when it does not expect an answer", () => {
    expect(check({ expectedSource: "none: no lineage record exists", expectedAnswerStatus: "refused" })).not.toThrow();
    expect(check({ expectedSource: "none: no lineage record exists" })).toThrow(/answered/);
  });

  it.each([
    [" ", /source/],
    ["Site Manual page:3", /SYNTH/],
    ["SYNTH-UAV-MAN-A17", /locator/],
    ["nonesuch manual page:3", /SYNTH/],
  ])("refuses the source %j", (expectedSource, message) => {
    expect(check({ expectedSource })).toThrow(message);
  });
});

describe("a case type outside plan §14.1", () => {
  it("does not parse", () => {
    const draft: unknown = JSON.parse(readFileSync(join(EVALS_DIR, "uav-expert", "drafts", "UAV-E001.json"), "utf8"));
    expect(EvalCase.safeParse(draft).success).toBe(true);
    expect(EvalCase.safeParse({ ...(draft as object), caseType: "trivia" }).success).toBe(false);
  });
});
