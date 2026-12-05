import { describe, expect, it, vi } from "vitest";

import {
  asPullLoopExtractor,
  createCommandBoxExtractor,
  OCR_LOW_CONFIDENCE_NOTE,
  OCR_LOW_CONFIDENCE_THRESHOLD,
  type BoxExtractResult,
  type CommandRunner,
} from "./box-extractor";
import { artifactSetRejection, MAX_ARTIFACT_NOTES, type ExtractorInput } from "./ocr-pull";

// Plan §16 (Forms/OCR row): "scanned page OCR low confidence surfaced". The box marks each artifact
// row whose engine confidence is below a named threshold with a named note, so the stored artifact
// carries the flag and not only a bare number.

const VERSION_ID = "44444444-4444-4444-8444-444444444444";

function engineReturning(rows: unknown): ReturnType<typeof createCommandBoxExtractor> {
  const run = vi.fn<CommandRunner>(async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ artifacts: rows }),
    stderr: "",
  }));
  return createCommandBoxExtractor({ commandFromEnv: () => "ocr-engine --json", run });
}

async function extractRows(rows: unknown): Promise<BoxExtractResult> {
  return engineReturning(rows).extract({
    bytes: new TextEncoder().encode("%PDF-1.4 synthetic scanned page"),
    mediaType: "application/pdf",
    sourceVersionId: VERSION_ID,
  });
}

function page(confidence: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    artifactIndex: 0,
    bodyText: "synthetic scanned page text",
    locator: { page: 1 },
    ...(confidence === undefined ? {} : { confidence }),
    ...extra,
  };
}

describe("localbox/box-extractor.ts — low OCR confidence note (T-211, plan §16 Forms/OCR)", () => {
  it("names the note and the threshold", () => {
    expect(OCR_LOW_CONFIDENCE_NOTE).toBe("ocr_low_confidence");
    expect(OCR_LOW_CONFIDENCE_THRESHOLD).toBe(0.6);
  });

  it("a page below the threshold completes with the low-confidence note and its confidence kept", async () => {
    await expect(extractRows([page(0.42)])).resolves.toEqual({
      ok: true,
      artifacts: [
        {
          artifactIndex: 0,
          bodyText: "synthetic scanned page text",
          locator: { page: 1 },
          confidence: 0.42,
          notes: ["ocr_low_confidence"],
        },
      ],
    });
  });

  it("a page at or above the threshold completes without the note", async () => {
    for (const confidence of [OCR_LOW_CONFIDENCE_THRESHOLD, 0.84, 1]) {
      const result = await extractRows([page(confidence)]);
      if (!result.ok) throw new Error("expected artifacts");
      expect(result.artifacts[0]).toEqual({
        artifactIndex: 0,
        bodyText: "synthetic scanned page text",
        locator: { page: 1 },
        confidence,
      });
    }
  });

  it("a page with no confidence completes without the note", async () => {
    const result = await extractRows([page(undefined)]);
    if (!result.ok) throw new Error("expected artifacts");
    expect(result.artifacts[0]).not.toHaveProperty("notes");
    expect(result.artifacts[0]).not.toHaveProperty("confidence");
  });

  it("marks only the low pages of a multi-page set", async () => {
    const result = await extractRows([
      page(0.95),
      { ...page(0.1), artifactIndex: 1, locator: { page: 2 } },
      { ...page(0.7), artifactIndex: 2, locator: { page: 3 } },
    ]);
    if (!result.ok) throw new Error("expected artifacts");
    expect(result.artifacts.map((a) => a.notes)).toEqual([undefined, ["ocr_low_confidence"], undefined]);
  });

  it("appends to the engine's own notes and does not duplicate a note the engine already set", async () => {
    const appended = await extractRows([page(0.3, { notes: ["skewed_scan"] })]);
    if (!appended.ok) throw new Error("expected artifacts");
    expect(appended.artifacts[0]?.notes).toEqual(["skewed_scan", "ocr_low_confidence"]);

    const already = await extractRows([page(0.3, { notes: ["ocr_low_confidence", "skewed_scan"] })]);
    if (!already.ok) throw new Error("expected artifacts");
    expect(already.artifacts[0]?.notes).toEqual(["ocr_low_confidence", "skewed_scan"]);
  });

  it("keeps a full engine note list within MAX_ARTIFACT_NOTES so the set is not refused", async () => {
    const engineNotes = Array.from({ length: MAX_ARTIFACT_NOTES }, (_, i) => `engine_note_${i}`);
    const result = await extractRows([page(0.2, { notes: engineNotes })]);
    if (!result.ok) throw new Error("expected artifacts");
    const notes = result.artifacts[0]?.notes ?? [];
    expect(notes).toEqual([...engineNotes.slice(0, MAX_ARTIFACT_NOTES - 1), "ocr_low_confidence"]);
    expect(artifactSetRejection(result.artifacts)).toBeUndefined();
  });

  it("leaves an engine note list already over MAX_ARTIFACT_NOTES for the pull loop to refuse", async () => {
    const engineNotes = Array.from({ length: MAX_ARTIFACT_NOTES + 1 }, (_, i) => `engine_note_${i}`);
    const result = await extractRows([page(0.2, { notes: engineNotes })]);
    if (!result.ok) throw new Error("expected artifacts");
    expect(artifactSetRejection(result.artifacts)).toBe("notes_shape");
  });

  it("still refuses a non-numeric confidence as malformed output", async () => {
    for (const confidence of ["0.3", null, { value: 0.3 }]) {
      await expect(extractRows([page(confidence)])).resolves.toEqual({
        ok: false,
        abortReason: "quality_failed",
        notes: ["ocr_output_malformed"],
      });
    }
  });

  it("a low-confidence page reaches the pull loop as an accepted artifact set carrying the note", async () => {
    const extractor = asPullLoopExtractor(engineReturning([page(0.42)]));
    const input: ExtractorInput = {
      payload: {
        jobId: "33333333-3333-4333-8333-333333333333",
        organisationId: "11111111-1111-4111-8111-111111111111",
        sourceVersionId: VERSION_ID,
        stage: "extract",
        executor: "local_box",
        dataClass: "client_confidential",
        parserGeneration: "v1",
        indexGeneration: 1,
        attempt: 1,
        leaseToken: "synthetic-lease-token-01",
        issuedAt: "2026-11-24T00:00:00.000Z",
      },
      url: "http://127.0.0.1/bytes/x",
      bytes: new TextEncoder().encode("%PDF-1.4 synthetic scanned page"),
    };
    const result = await extractor.extract(input);
    expect(result.outcome).toBe("extracted");
    if (result.outcome !== "extracted") throw new Error("expected extracted");
    expect(result.artifacts[0]?.notes).toEqual(["ocr_low_confidence"]);
    expect(artifactSetRejection(result.artifacts)).toBeUndefined();
  });
});
