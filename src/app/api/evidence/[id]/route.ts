import { chatEnv } from "@/platform/chat/adapters";
import { evidenceHttpDeps, handleEvidenceGet } from "@/platform/chat/evidence-http";

// Lane 1 HTTP surface (T-203, F24): opens the file behind one citation. `[id]` is the citation's
// `chunkId`. Handler and tests live in `src/platform/chat/`.

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return handleEvidenceGet(request, id, evidenceHttpDeps(chatEnv()));
}
