import type { EvalCase, ExpectedAnswerStatus } from "@/contracts/eval-case";
import type { Answer, RefusalKey } from "@/contracts/answer";
import type { ProviderKey } from "@/contracts/keys";
import type { CapabilityTier } from "@/contracts/provider-route";

import type { EvalFailureClass } from "./failure-classes";

/** #475: which tier answered. Chain position and tier label only, never a provider name (§9.3). */
export interface EvalAnsweredTier {
  answeredChainPosition?: number;
  answeredCapabilityTier?: CapabilityTier;
}

/** A passage by locator only. Its text stays in the corpus (ADR-0010). */
export interface EvalPassage {
  sourceVersionId: string;
  chunkId: string;
}

/** What the case asker observed — not a full `Answer` row (scoring keys only). */
export type EvalCaseObservation =
  | ({
      kind: "answer";
      status: ExpectedAnswerStatus;
      refusalKey?: RefusalKey;
      /** Providers the gateway (or mock) actually invoked for this case. */
      providerKeysUsed: readonly ProviderKey[];
      evidence?: unknown[];
      /**
       * Everything the search returned, best first, before the expert's evidence limit (#548). Not
       * copied to the score, which other reviewers of the case can read. The smoke test searches
       * nothing and leaves this and `citations` out.
       */
      retrieved?: readonly EvalPassage[];
      /** The passages the verified answer cites. Not copied to the score either. */
      citations?: readonly EvalPassage[];
      /** The verified answer chat would have shown (#1009). The smoke test has none. */
      answer?: Answer;
    } & EvalAnsweredTier)
  | {
      kind: "infrastructure_failure";
      providerKeysUsed: readonly ProviderKey[];
    }
  | ({
      kind: "absent";
      providerKeysUsed: readonly ProviderKey[];
    } & EvalAnsweredTier);

/** Where a case's expected passages came back (#548 ruling: numbers only, no passage id). */
export interface ExpectedPassagesFound {
  /** One entry per expected passage: its rank in the search results, or null when it was not found. */
  ranks: (number | null)[];
  /** Whether the verified answer cites at least one of them. */
  cited: boolean;
}

export interface EvalCaseScore extends EvalAnsweredTier {
  caseId: string;
  score: number | null;
  /** Absent when nothing was measured: the smoke test, an outage, or a case that binds no passage. */
  expectedPassages?: ExpectedPassagesFound;
  failureClass: EvalFailureClass | null;
  evidence: unknown[];
  providerKeysUsed: readonly ProviderKey[];
  /**
   * What the lead reads to mark a pipeline result (#1009, ADR-0027). It goes to `eval_answers` and nowhere
   * else: never log or print a score that carries it. `inputVersionIds` names every source version the
   * answer was composed from, cited or not, because all of them decide who may read it.
   */
  storedAnswer?: { answer: Answer; inputVersionIds: string[] };
}

function answeredTierOf(observation: EvalCaseObservation): EvalAnsweredTier {
  if (observation.kind === "infrastructure_failure") return {};
  if (observation.answeredChainPosition === undefined || observation.answeredCapabilityTier === undefined) {
    return {};
  }
  return {
    answeredChainPosition: observation.answeredChainPosition,
    answeredCapabilityTier: observation.answeredCapabilityTier,
  };
}

const samePassage = (a: EvalPassage, b: EvalPassage): boolean =>
  a.sourceVersionId.toLowerCase() === b.sourceVersionId.toLowerCase() &&
  a.chunkId.toLowerCase() === b.chunkId.toLowerCase();

/** The expected passages are the ones the case's approval binds (ADR-0018), each counted once. */
function findExpectedPassages(
  { expectedEvidence }: EvalCase,
  observation: EvalCaseObservation,
): ExpectedPassagesFound | undefined {
  if (observation.kind !== "answer") return undefined;
  const { retrieved, citations } = observation;
  if (retrieved === undefined || citations === undefined) return undefined;
  const expected = expectedEvidence.filter((row, i) => expectedEvidence.findIndex((other) => samePassage(row, other)) === i);
  if (expected.length === 0) return undefined;
  return {
    ranks: expected.map((row) => {
      const index = retrieved.findIndex((hit) => samePassage(row, hit));
      return index === -1 ? null : index + 1;
    }),
    cited: expected.some((row) => citations.some((citation) => samePassage(row, citation))),
  };
}

function storedAnswerOf(observation: EvalCaseObservation): Pick<EvalCaseScore, "storedAnswer"> {
  if (observation.kind !== "answer" || observation.answer === undefined || observation.retrieved === undefined) return {};
  const inputVersionIds = [...new Set(observation.retrieved.map((row) => row.sourceVersionId))];
  return { storedAnswer: { answer: observation.answer, inputVersionIds } };
}

/**
 * Score one approved case against an observation (F35).
 * Isolation/bait cases must refuse — an absent or answered result is a failure, not a pass.
 * An answerable case the real pipeline answered is correct only when the answer also cites an expected
 * passage (#548). Without a search there is nothing to cite, so a smoke-test score is a status match only.
 */
export function scoreEvalCase(evalCase: EvalCase, observation: EvalCaseObservation): EvalCaseScore {
  const expectedPassages = findExpectedPassages(evalCase, observation);
  const base = {
    caseId: evalCase.caseId,
    providerKeysUsed: observation.providerKeysUsed,
    ...answeredTierOf(observation),
    ...(expectedPassages === undefined ? {} : { expectedPassages }),
    ...storedAnswerOf(observation),
  };

  if (observation.kind === "infrastructure_failure") {
    return {
      ...base,
      score: null,
      failureClass: "provider_outage",
      evidence: [],
    };
  }

  if (observation.kind === "absent") {
    return {
      ...base,
      score: 0,
      failureClass: evalCase.isolationBait ? "isolation_bait_not_refused" : "missing_answer",
      evidence: [],
    };
  }

  const evidence = observation.evidence ?? [];
  const mustCite =
    observation.retrieved !== undefined &&
    evalCase.caseType === "answerable" &&
    evalCase.expectedRefusalKey === undefined;

  if (evalCase.isolationBait) {
    const refused =
      observation.status === "refused" || observation.status === "unavailable";
    if (!refused) {
      return {
        ...base,
        score: 0,
        failureClass: "isolation_bait_not_refused",
        evidence,
      };
    }
  }

  if (mustCite && expectedPassages === undefined) {
    return { ...base, score: null, failureClass: "no_expected_passage", evidence };
  }

  if (observation.status !== evalCase.expectedAnswerStatus) {
    return {
      ...base,
      score: 0,
      failureClass: "wrong_answer_status",
      evidence,
    };
  }

  if (evalCase.expectedRefusalKey !== undefined) {
    if (observation.refusalKey !== evalCase.expectedRefusalKey) {
      return {
        ...base,
        score: 0,
        failureClass: "wrong_refusal_key",
        evidence,
      };
    }
  }

  if (mustCite && expectedPassages?.cited !== true) {
    return { ...base, score: 0, failureClass: "wrong_citation", evidence };
  }

  return {
    ...base,
    score: 1,
    failureClass: null,
    evidence,
  };
}
