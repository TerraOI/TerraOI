import { chatEnv } from "@/platform/chat/adapters";

import { handlePassagesPost } from "../../../evidence-http";
import { decisionHttpDeps } from "../../../review-http";

// POST /evals/[caseId]/evidence/passages: search for a passage, or open a document (T-303, ADR-0018 slice 4).
// The host comes from `request.url` (ADR-0006 rule 3); the handler and its rules live in `evidence-http.ts`.
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }): Promise<Response> {
  return handlePassagesPost(request, (await params).caseId, decisionHttpDeps(chatEnv()));
}
