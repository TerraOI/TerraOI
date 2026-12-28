import { chatEnv } from "@/platform/chat/adapters";

import { handleMarkPost } from "../marking-http";
import { decisionHttpDeps } from "../review-http";

// POST /evals/mark: mark one answer of an eval run (T-303, #548). The host comes from `request.url`
// (ADR-0006 rule 3); the handler and its rules live in `../marking-http.ts`.
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleMarkPost(request, decisionHttpDeps(chatEnv()));
}
