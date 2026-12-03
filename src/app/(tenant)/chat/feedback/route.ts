import { buildSessionReader, chatEnv } from "@/platform/chat/adapters";
import { handleFeedbackPost } from "@/platform/chat/feedback-http";

// POST /chat/feedback: the answer rating endpoint (T-302 PR-2). Handler and tests live in
// `src/platform/chat/feedback-http.ts`. The host comes from `request.url` (ADR-0006 rule 3), the
// tenant from the verified session only, and the access token never leaves the session reader.
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  const env = chatEnv();
  return handleFeedbackPost(request, {
    session: buildSessionReader(env),
    rpc: { postgrestBaseUrl: env.SUPABASE_URL },
  });
}
