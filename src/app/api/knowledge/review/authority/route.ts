import { reviewDepsForRequest, reviewUnavailableResponse } from "@/platform/knowledge/review-adapters";
import { handleSetSourceAuthority } from "@/platform/knowledge/review-handlers";

// Lane 2 HTTP surface (FAQ-0005, #708): `POST /api/knowledge/review/authority` sets how authoritative a waiting
// or published version is, via `set_source_authority_v1`. Handler and tests live in
// `src/platform/knowledge/`; this file only wires it.

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const deps = await reviewDepsForRequest(request);
  if (deps === null) return reviewUnavailableResponse();
  return handleSetSourceAuthority(request, deps);
}
