import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { EvalCase } from "@/contracts/eval-case";

import { loadAndParseCase } from "./case-validation";

const DRAFT: unknown = JSON.parse(readFileSync(new URL("./uav-expert/drafts/UAV-E001.json", import.meta.url), "utf8"));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeCase(content: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "eval-case-"));
  roots.push(root);
  const path = join(root, "UAV-E001.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
}

describe("loadAndParseCase", () => {
  it("refuses an approved case file, even a valid one: approved cases stay in the database (#963)", () => {
    const approved = EvalCase.parse({
      ...(DRAFT as Record<string, unknown>),
      status: "approved",
      approvedBy: "synthetic-reviewer",
      approvedAt: "2026-12-01T00:00:00Z",
      expectedEvidence: [
        {
          kind: "chunk",
          sourceVersionId: "11111111-1111-4111-8111-111111111111",
          chunkId: "synthetic-chunk",
          span: { startChar: 0, endChar: 1 },
        },
      ],
    });
    expect(() => loadAndParseCase(writeCase(approved), "uav-expert")).toThrow(/#963/);
    expect(loadAndParseCase(writeCase(DRAFT), "uav-expert").caseId).toBe("UAV-E001");
  });

  it("refuses a draft that names no synthetic document: a case for real documents stays in the database (#999)", () => {
    const real = EvalCase.parse({ ...(DRAFT as Record<string, unknown>), expectedFixtures: [] });
    expect(() => loadAndParseCase(writeCase(real), "uav-expert")).toThrow(/#999/);
  });
});
