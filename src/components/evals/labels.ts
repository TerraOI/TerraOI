import type { EvalCaseOrigin } from "@/contracts/eval-case";
import type { EvalCaseSourceState } from "@/platform/evals/eval-case-review";

export const ORIGIN_LABEL: Record<EvalCaseOrigin, string> = {
  agent_drafted: "Agent drafted",
  expert_written: "Expert written",
  pilot: "Pilot feedback",
};

export const SOURCE_STATE_LABEL: Record<EvalCaseSourceState, string> = {
  none: "No source version named",
  current: "Source is current",
  superseded: "Source replaced by a newer version",
  revoked: "Source revoked",
  evidence_outdated: "Data class or evidence does not fit now",
};
