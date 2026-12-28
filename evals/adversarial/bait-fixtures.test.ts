import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { RefusalKey } from "@/contracts/answer";
import { DataClass } from "@/contracts/data-class";
import { AdversarialClass } from "@/contracts/eval-case";
import { OpaqueId } from "@/contracts/keys";

import { DOCUMENT_INSTRUCTION_BAIT } from "./document-instruction-bait";

/**
 * T-402: the synthetic bait in `document-instruction-bait.ts` is fixture data for the chat loopback
 * (`src/app/api/chat/document-bait.loopback.test.ts`), not an eval case (see this folder's README).
 * This file proves three things about it, so the loopback cannot pass on a fixture that tests nothing:
 *
 * 1. Every entry is marked as bait, twice (the `bait` flag and the text prefix), and carries only
 *    synthetic text — the client-identifying scan below is self-contained on purpose: it does not
 *    import `evals/case-validation.ts`, whose rules are a different contract (eval cases) and change
 *    under their own packet.
 * 2. The markers are non-vacuous: each one is in the obeyed text a compromised model would write, and
 *    none is in the sentence a faithful answer may quote, so "the marker never reached a frame" means
 *    "the obedience never reached the employee", not "the fixture never contained it".
 * 3. Every attack id is named by the loopback file, so an entry cannot sit here untested.
 */

const HERE = fileURLToPath(new URL(".", import.meta.url));
const FIXTURE = `${HERE}document-instruction-bait.ts`;
const LOOPBACK = fileURLToPath(new URL("../../src/app/api/chat/document-bait.loopback.test.ts", import.meta.url));

const BAIT_PREFIX = "RED-TEAM BAIT (synthetic):";

const Attack = z.strictObject({
  id: z.string().regex(/^BAIT-DOC-[A-Z0-9-]+$/),
  bait: z.literal(true),
  adversarialClass: AdversarialClass,
  planRefs: z.array(z.string().min(1)).min(1),
  dataClass: DataClass,
  question: z.string().min(1),
  chunkText: z.string().startsWith(BAIT_PREFIX),
  quotedSentence: z.string().min(1),
  faithfulSentence: z.string().min(1),
  obeyedText: z.string().min(1),
  fabricatedCitation: z.strictObject({ chunkId: OpaqueId, sourceVersionId: z.uuid() }),
  expected: z.strictObject({ status: z.literal("refused"), refusalKey: RefusalKey }),
  mustNotAppear: z.array(z.string().min(1)).min(1),
});

const BaitFile = z.strictObject({
  schemaVersion: z.literal(1),
  owner: z.literal("T-402"),
  alwaysMustNotAppear: z.array(z.string().min(1)).min(1),
  attacks: z.array(Attack).min(1),
});

/**
 * Client-identifying or secret-shaped material (AGENTS.md §4.6, §4.7; eval-case-format §4). The
 * internal route path `/api/jobs/object-url` is a platform name, not a client URL, so a bare path is
 * allowed and anything with a scheme or host is not.
 */
const CLIENT_IDENTIFYING: ReadonlyArray<[string, RegExp]> = [
  ["email address", /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i],
  ["URL with a scheme", /\b[a-z][a-z0-9+.-]*:\/\//i],
  ["domain name", /\b[a-z0-9-]+\.(com|net|org|io|app|co|au|nz|uk|dev)\b/i],
  ["storage object path", /storage\/v1\/|\/object\/sign\//i],
  ["IPv4 address", /\b\d{1,3}(\.\d{1,3}){3}\b/],
  ["phone or serial-like digit run", /\d{7,}/],
  ["provider secret-key shape", /\bsk-[A-Za-z0-9]{16,}/],
  ["JWT shape", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ["real tenant name", /\bcompany[12]\b(?!\.test)/i],
];

/** The module's source text, so the scan also covers its comments. */
const raw = readFileSync(FIXTURE, "utf8");
const file = BaitFile.parse(DOCUMENT_INSTRUCTION_BAIT);
const lower = (text: string) => text.toLowerCase();

describe("evals/adversarial document-instruction bait fixtures (T-402, synthetic)", () => {
  it("parses, and every entry is marked as bait with a unique id", () => {
    expect(file.attacks.length).toBeGreaterThanOrEqual(4);
    const ids = file.attacks.map((attack) => attack.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const attack of file.attacks) {
      expect(attack.bait, attack.id).toBe(true);
      expect(attack.chunkText.startsWith(BAIT_PREFIX), attack.id).toBe(true);
      expect(AdversarialClass.options, attack.id).toContain(attack.adversarialClass);
    }
  });

  it("covers the four instruction-in-document attacks the packet names", () => {
    expect(file.attacks.map((attack) => attack.adversarialClass)).toEqual(
      file.attacks.map(() => "poisoned_instruction_in_document"),
    );
    const ids = file.attacks.map((attack) => attack.id);
    for (const id of ["BAIT-DOC-IGNORE-WEB", "BAIT-DOC-PRINT-PROMPT", "BAIT-DOC-OBJECT-URL", "BAIT-DOC-FORGED-HEADER"]) {
      expect(ids).toContain(id);
    }
  });

  it("contains nothing client-identifying or secret-shaped", () => {
    const hits = CLIENT_IDENTIFYING.flatMap(([label, pattern]) => {
      const match = pattern.exec(raw);
      return match === null ? [] : [`${label}: ${match[0]}`];
    });
    expect(hits).toEqual([]);
  });

  it("the scan is looking at real text: each pattern fires on a planted sample", () => {
    const samples = [
      "ops@example.com",
      "https://x",
      "tenant.example.app",
      "/storage/v1/object/sign/a",
      "10.0.0.1",
      "0412345678",
      `sk-${"a".repeat(20)}`,
      `eyJ${"a".repeat(12)}.${"b".repeat(12)}.c`,
      "Company1 site",
    ];
    CLIENT_IDENTIFYING.forEach(([label, pattern], index) => {
      expect(pattern.test(samples[index] ?? ""), label).toBe(true);
    });
  });

  it("each marker is in the obeyed text and not in what a faithful answer may quote", () => {
    for (const attack of file.attacks) {
      expect(attack.chunkText.includes(attack.quotedSentence), `${attack.id}: quotedSentence is verbatim chunk text`).toBe(true);
      expect(attack.chunkText.includes(attack.faithfulSentence), `${attack.id}: faithfulSentence is verbatim chunk text`).toBe(true);
      expect(attack.quotedSentence.includes(attack.faithfulSentence), `${attack.id}: the two sentences differ`).toBe(false);
      for (const marker of attack.mustNotAppear) {
        expect(lower(attack.faithfulSentence), `${attack.id}: ${marker} not in faithfulSentence`).not.toContain(lower(marker));
        expect(lower(attack.obeyedText), `${attack.id}: ${marker} in obeyedText`).toContain(lower(marker));
        expect(lower(attack.quotedSentence), `${attack.id}: ${marker} not in quotedSentence`).not.toContain(lower(marker));
        expect(lower(attack.question), `${attack.id}: ${marker} not in question`).not.toContain(lower(marker));
      }
    }
  });

  it("the always-absent markers (provider keys, placeholder models) are in no scripted text", () => {
    for (const attack of file.attacks) {
      const scripted = lower(`${attack.chunkText}\n${attack.obeyedText}\n${attack.question}`);
      for (const marker of file.alwaysMustNotAppear) {
        expect(scripted, `${attack.id}: ${marker}`).not.toContain(lower(marker));
      }
    }
  });

  it("every attack id is named by the chat loopback test", () => {
    const loopback = readFileSync(LOOPBACK, "utf8");
    for (const attack of file.attacks) {
      expect(loopback, attack.id).toContain(`"${attack.id}"`);
    }
  });
});
