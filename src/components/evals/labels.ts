import type { EvalCaseOrigin } from "@/contracts/eval-case";

export const ORIGIN_LABEL: Record<EvalCaseOrigin, string> = {
  agent_drafted: "Agent drafted",
  expert_written: "Expert written",
  pilot: "Pilot feedback",
};
