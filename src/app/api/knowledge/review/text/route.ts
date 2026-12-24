import { reviewDepsForRequest, reviewTextConfig, reviewUnavailableResponse } from "@/platform/knowledge/review-adapters";
import { readReviewText } from "@/platform/knowledge/review-text";
import { handleReviewText } from "@/platform/knowledge/review-text-handlers";

// Lane 2 HTTP surface (FAQ-0005, #848): `POST /api/knowledge/review/text` reads one reading page of a
// waiting document's extracted text via `read_knowledge_review_text_v1`. The handler lives in
// `src/platform/knowledge/`; this file only wires it.

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const deps = await reviewDepsForRequest(request);
  const config = reviewTextConfig();
  if (deps === null || config === null) return reviewUnavailableResponse();
  return handleReviewText(request, {
    resolveContext: deps.resolveContext,
    accessToken: deps.accessToken,
    read: (caller, asked) => readReviewText(caller, asked, config),
  });
}
