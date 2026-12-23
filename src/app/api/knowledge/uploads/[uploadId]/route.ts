import { uploadDepsForRequest, uploadUnavailableResponse } from "@/platform/knowledge/upload-adapters";
import { handleUploadStatus } from "@/platform/knowledge/upload-session";

// Lane 2 HTTP surface (FAQ-0005, #11): `GET /api/knowledge/uploads/:id` tells the member who began an
// upload where its version is now (T-211). Handler + tests: `upload-session.ts`.

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const deps = await uploadDepsForRequest(request);
  if (deps === null) return uploadUnavailableResponse();
  return handleUploadStatus(request, deps);
}
