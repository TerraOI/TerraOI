import { reviewDepsForRequest, reviewTextConfig } from "@/platform/knowledge/review-adapters";
import { handleReviewFileGet, openReviewFile } from "@/platform/knowledge/review-file";

// Lane 2 HTTP surface (FAQ-0005, #848, ADR-0028): opens the uploaded file of a waiting document. `[id]` is
// the source version. The handler and its tests live in `src/platform/knowledge/`.

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  const deps = await reviewDepsForRequest(request);
  const config = reviewTextConfig();
  if (deps === null || config === null) return handleReviewFileGet(request, id, null);
  return handleReviewFileGet(request, id, {
    resolveContext: deps.resolveContext,
    accessToken: deps.accessToken,
    open: (caller, sourceVersionId, signal) => openReviewFile(caller, sourceVersionId, config, { signal }),
  });
}
