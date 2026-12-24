import { chatEnv } from "@/platform/chat/adapters";
import { feedbackHttpDeps } from "@/platform/chat/feedback-http";
import { handleSubmissionAudiencesPost } from "@/platform/chat/submission-audiences-http";

// POST /knowledge/submissions/audiences: which audiences the server allows for one of the caller's own
// runs (T-302, FAQ-0018). Handler and tests live in `src/platform/chat/submission-audiences-http.ts`;
// the session reader and RPC config are the ones `POST /chat/feedback` uses. It is a read: the
// submission itself goes to T-302b's `POST /api/knowledge/submissions`.
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleSubmissionAudiencesPost(request, feedbackHttpDeps(chatEnv()));
}
