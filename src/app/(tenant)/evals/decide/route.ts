import { chatEnv } from "@/platform/chat/adapters";

import { decisionHttpDeps, handleDecisionPost } from "../review-http";

// POST /evals/decide: approve or reject one eval case (T-303). The host comes from `request.url`
// (ADR-0006 rule 3); the handler and its rules live in `../review-http.ts`.
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleDecisionPost(request, decisionHttpDeps(chatEnv()));
}
