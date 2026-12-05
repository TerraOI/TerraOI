import { chatEnv } from "@/platform/chat/adapters";
import { feedbackHttpDeps, handleFeedbackPost } from "@/platform/chat/feedback-http";

// POST /chat/feedback: the answer rating endpoint (T-302 PR-2). Handler, deps builder and tests
// live in `src/platform/chat/feedback-http.ts`. The host comes from `request.url` (ADR-0006 rule
// 3), the tenant from the verified session only, and the access token never leaves the session
// reader. The PostgREST base is `<SUPABASE_URL>/rest/v1` (R-5), derived in `feedbackHttpDeps`.
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleFeedbackPost(request, feedbackHttpDeps(chatEnv()));
}
