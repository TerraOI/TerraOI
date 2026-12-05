import { reviewDepsForRequest, reviewUnavailableResponse } from "@/platform/knowledge/review-adapters";
import { handleReclassCollection } from "@/platform/knowledge/review-handlers";

// Lane 2 HTTP surface (FAQ-0005, #11): `POST /api/knowledge/review/reclass` raises a collection
// data class via `review_reclass_v1` (#21). The handler and every test live in
// `src/platform/knowledge/`; this file only wires it.

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const deps = await reviewDepsForRequest(request);
  if (deps === null) return reviewUnavailableResponse();
  return handleReclassCollection(request, deps);
}
