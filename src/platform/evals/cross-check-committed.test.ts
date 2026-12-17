import { describe, expect, it } from "vitest";

import { EvalCase } from "@/contracts/eval-case";

import { crossCheckCommittedCases } from "./cross-check-committed";
import type { ExportedEvalCase } from "./export-approved-cases";

// Synthetic ids only (AGENTS.md §4.7).
const APPROVER = "00000000-0000-4000-8000-0000000000a2";
const OTHER_APPROVER = "00000000-0000-4000-8000-0000000000a3";
const APPROVED_AT_Z = "2026-11-21T12:00:00.000Z";
const APPROVED_AT_PG = "2026-11-21 12:00:00+00:00";

const BODY = {
  schemaVersion: 1,
  caseType: "answerable",
  expectedAnswerPoints: ["Names the three checks the manual lists and cites the source version."],
  expectedClaimTypes: ["source_fact"],
  expectedAnswerStatus: "answered",
  citationRequired: true,
  projectScope: "synth-tenant-wide",
  forbiddenClaims: ["Must not invent compliance claims."],
  isolationBait: false,
  adversarialClass: null,
  expectedSource: "SYNTH-UAV-MAN-A17 page:12 section:3.2.1",
  expectedFixtures: ["SYNTH-UAV-MAN-A17"],
  expectedEvidence: [
    {
      kind: "chunk",
      sourceVersionId: "11111111-1111-4111-8111-111111111101",
      chunkId: "chunk-synth-uav-e001",
      span: { startChar: 0, endChar: 40 },
    },
  ],
  draftedBy: "agent (T-315 draft)",
  draftedOn: "2026-11-06",
} as const;

function row(caseKey: string, overrides: Partial<ExportedEvalCase> = {}): ExportedEvalCase {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    caseKey,
    expertKey: "uav-expert",
    origin: "expert_written",
    question: "What do we have to check on UAV-A17 before a training flight?",
    dataClass: "internal",
    approvedBy: APPROVER,
    approvedAt: APPROVED_AT_Z,
    payload: structuredClone(BODY) as unknown as Record<string, unknown>,
    ...overrides,
  };
}

function committed(caseId: string, overrides: Record<string, unknown> = {}): EvalCase {
  return EvalCase.parse({
    ...structuredClone(BODY),
    caseId,
    expertKey: "uav-expert",
    status: "approved",
    origin: "expert_written",
    question: "What do we have to check on UAV-A17 before a training flight?",
    dataClass: "internal",
    approvedBy: APPROVER,
    approvedAt: APPROVED_AT_Z,
    ...overrides,
  });
}

describe("crossCheckCommittedCases (#82: nightly cross-check of committed approved cases)", () => {
  it("reports nothing when every committed file matches its approved row", () => {
    const result = crossCheckCommittedCases([committed("UAV-E001")], [row("UAV-E001")]);
    expect(result).toEqual({ mismatches: [], notYetCommitted: [] });
  });

  it("flags a committed approved file that has no approved row", () => {
    const result = crossCheckCommittedCases([committed("UAV-E001")], []);
    expect(result.mismatches).toEqual([
      { kind: "no_approved_row", expertKey: "uav-expert", caseKey: "UAV-E001" },
    ]);
  });

  it("matches on expertKey as well as caseKey", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001")],
      [row("UAV-E001", { expertKey: "gpr-expert" })],
    );
    expect(result.mismatches).toEqual([
      { kind: "no_approved_row", expertKey: "uav-expert", caseKey: "UAV-E001" },
    ]);
    expect(result.notYetCommitted).toEqual([{ expertKey: "gpr-expert", caseKey: "UAV-E001" }]);
  });

  it("flags an approvedBy that differs from the approved row", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001")],
      [row("UAV-E001", { approvedBy: OTHER_APPROVER })],
    );
    expect(result.mismatches).toEqual([
      {
        kind: "approved_by_differs",
        expertKey: "uav-expert",
        caseKey: "UAV-E001",
        committed: APPROVER,
        exported: OTHER_APPROVER,
      },
    ]);
  });

  it("compares approvedAt as instants, so Postgres '+00:00' equals the file's 'Z'", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001")],
      [row("UAV-E001", { approvedAt: APPROVED_AT_PG })],
    );
    expect(result.mismatches).toEqual([]);
  });

  it("flags an approvedAt that is a different instant", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001")],
      [row("UAV-E001", { approvedAt: "2026-11-21 12:00:01+00:00" })],
    );
    expect(result.mismatches).toEqual([
      {
        kind: "approved_at_differs",
        expertKey: "uav-expert",
        caseKey: "UAV-E001",
        committed: APPROVED_AT_Z,
        exported: "2026-11-21 12:00:01+00:00",
      },
    ]);
  });

  it("flags an unparseable exported approvedAt instead of treating it as equal", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001")],
      [row("UAV-E001", { approvedAt: "not-a-time" })],
    );
    expect(result.mismatches.map((m) => m.kind)).toEqual(["approved_at_differs"]);
  });

  it("flags payload drift against exportedCaseToEvalCaseJson and names the drifted keys", () => {
    const drifted = row("UAV-E001", {
      question: "A reworded question that the committed file does not have?",
      payload: {
        ...(structuredClone(BODY) as unknown as Record<string, unknown>),
        expectedEvidence: [
          {
            kind: "chunk",
            sourceVersionId: "11111111-1111-4111-8111-111111111101",
            chunkId: "chunk-synth-uav-e001",
            span: { startChar: 0, endChar: 41 },
          },
        ],
      },
    });
    const result = crossCheckCommittedCases([committed("UAV-E001")], [drifted]);
    expect(result.mismatches).toEqual([
      {
        kind: "payload_drift",
        expertKey: "uav-expert",
        caseKey: "UAV-E001",
        keys: ["expectedEvidence", "question"],
      },
    ]);
  });

  it("flags a key present on only one side as payload drift", () => {
    const payload = structuredClone(BODY) as unknown as Record<string, unknown>;
    delete payload.forbiddenClaims;
    const result = crossCheckCommittedCases([committed("UAV-E001")], [row("UAV-E001", { payload })]);
    expect(result.mismatches).toEqual([
      { kind: "payload_drift", expertKey: "uav-expert", caseKey: "UAV-E001", keys: ["forbiddenClaims"] },
    ]);
  });

  it("ignores object key order at every depth, as jsonb returns nested keys reordered", () => {
    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .reverse()
          .map(([k, v]) => [k, reverseKeys(v)]),
      );
    };
    const reordered = reverseKeys(structuredClone(BODY)) as Record<string, unknown>;
    const result = crossCheckCommittedCases([committed("UAV-E001")], [row("UAV-E001", { payload: reordered })]);
    expect(result.mismatches).toEqual([]);
  });

  it("flags an array that gained an entry as payload drift", () => {
    const payload = structuredClone(BODY) as unknown as Record<string, unknown>;
    payload.expectedAnswerPoints = [...BODY.expectedAnswerPoints, "An extra point added after the file was committed."];
    const result = crossCheckCommittedCases([committed("UAV-E001")], [row("UAV-E001", { payload })]);
    expect(result.mismatches).toEqual([
      { kind: "payload_drift", expertKey: "uav-expert", caseKey: "UAV-E001", keys: ["expectedAnswerPoints"] },
    ]);
  });

  it("always fails a committed origin='pilot' file, even with a matching row (#102)", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001", { origin: "pilot" })],
      [row("UAV-E001", { origin: "pilot" })],
    );
    expect(result.mismatches).toEqual([
      { kind: "pilot_origin", expertKey: "uav-expert", caseKey: "UAV-E001" },
    ]);
  });

  it("fails a committed origin='pilot' file that has no approved row", () => {
    const result = crossCheckCommittedCases([committed("UAV-E001", { origin: "pilot" })], []);
    expect(result.mismatches).toEqual([
      { kind: "pilot_origin", expertKey: "uav-expert", caseKey: "UAV-E001" },
    ]);
  });

  it("lists an approved row with no committed file as not yet committed, not as a mismatch", () => {
    const result = crossCheckCommittedCases(
      [committed("UAV-E001")],
      [row("UAV-E001"), row("UAV-E002"), row("UAV-E003", { origin: "pilot" })],
    );
    expect(result.mismatches).toEqual([]);
    // A pilot row is never exportable (#102), so it is never owed as a committed file.
    expect(result.notYetCommitted).toEqual([{ expertKey: "uav-expert", caseKey: "UAV-E002" }]);
  });

  it("reports mismatches ordered by expertKey, then caseKey, whatever the input order", () => {
    // The gpr-expert case key sorts after the uav-expert ones, so a caseKey-only sort would fail.
    const result = crossCheckCommittedCases(
      [committed("UAV-E002"), committed("UAV-E001"), committed("ZZ-E001", { expertKey: "gpr-expert" })],
      [
        row("UAV-E002", { approvedBy: OTHER_APPROVER }),
        row("UAV-E001", { approvedBy: OTHER_APPROVER, approvedAt: "2026-11-22T00:00:00.000Z", dataClass: "restricted" }),
      ],
    );
    expect(result.mismatches.map((m) => [m.expertKey, m.caseKey, m.kind])).toEqual([
      ["gpr-expert", "ZZ-E001", "no_approved_row"],
      ["uav-expert", "UAV-E001", "approved_by_differs"],
      ["uav-expert", "UAV-E001", "approved_at_differs"],
      ["uav-expert", "UAV-E001", "payload_drift"],
      ["uav-expert", "UAV-E002", "approved_by_differs"],
    ]);
  });

  it("lists not-yet-committed rows ordered by expertKey, then caseKey, whatever the input order", () => {
    // The gpr-expert case key sorts after the uav-expert ones, so a caseKey-only sort would fail.
    const result = crossCheckCommittedCases(
      [],
      [row("UAV-E005"), row("UAV-E004"), row("ZZ-E009", { expertKey: "gpr-expert" })],
    );
    expect(result.notYetCommitted).toEqual([
      { expertKey: "gpr-expert", caseKey: "ZZ-E009" },
      { expertKey: "uav-expert", caseKey: "UAV-E004" },
      { expertKey: "uav-expert", caseKey: "UAV-E005" },
    ]);
  });
});
