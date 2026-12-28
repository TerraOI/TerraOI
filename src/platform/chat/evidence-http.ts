import type { HostAdapterOptions } from "@/platform/tenancy/host";
import { SAFE_FAILURE_MESSAGE, type TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { buildSessionReader, type ChatEnv } from "./adapters";
import { openCitedSource, type CitedSourceDeps, type CitedSourceFailureReason } from "./cited-source";
import type { ChatSessionRead } from "./http";

/**
 * `GET /api/evidence/[id]`: opens the file behind one citation (T-203, F24; #296, ADR-0014).
 *
 * The tenant and the reader come from the routed host and the verified session, and the database
 * decides again on every click (`openCitedSource`). The person sees a refusal in a browser tab, so it is
 * one plain sentence. The same sentence covers an unknown id and a source the reader may not open.
 */

export interface EvidenceHttpDeps {
  session(request: Request): Promise<ChatSessionRead>;
  source: Omit<CitedSourceDeps, "signal">;
}

export function evidenceHttpDeps(
  env: Partial<ChatEnv>,
  options: { hostOptions?: HostAdapterOptions; fetchImpl?: FetchImpl } = {},
): EvidenceHttpDeps {
  return {
    session: buildSessionReader(env, options.hostOptions),
    source: {
      supabaseUrl: env.SUPABASE_URL,
      publishableKey: env.SUPABASE_ANON_KEY,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    },
  };
}

export const EVIDENCE_MESSAGE = {
  not_available:
    "This document cannot be opened. It may have been replaced or removed, or you may no longer have access to it. The quote in your answer shows what was cited.",
  no_file: "This source has no file to open. The quote in your answer shows what was cited.",
} as const;

function sentence(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

/** #556: refused opens are counted in the log by reason, with no id of any kind. */
function refused(status: number, reason: TenantFailureReason | CitedSourceFailureReason | "not_available", text: string): Response {
  console.info("citation open refused", { reason });
  return sentence(status, text);
}

export async function handleEvidenceGet(request: Request, id: string, deps: EvidenceHttpDeps): Promise<Response> {
  const session = await deps.session(request);
  if (!session.ok) {
    const { reason } = session;
    return refused(reason === "no_session" ? 401 : reason === "backend_failure" ? 503 : 403, reason, SAFE_FAILURE_MESSAGE[reason]);
  }
  if (session.accessToken === null) return refused(401, "no_session", SAFE_FAILURE_MESSAGE.no_session);

  const opened = await openCitedSource(session.context, session.accessToken, id, { ...deps.source, signal: request.signal });
  switch (opened.kind) {
    case "stream":
      return new Response(opened.body, { status: 200, headers: opened.headers });
    case "no_file":
      return sentence(404, EVIDENCE_MESSAGE.no_file);
    case "not_available":
      return refused(404, "not_available", EVIDENCE_MESSAGE.not_available);
    case "failed":
      // The database no longer accepts this member, for example after a suspension in this very second.
      if (opened.reason === "tenancy") return refused(403, opened.reason, EVIDENCE_MESSAGE.not_available);
      return refused(503, opened.reason, SAFE_FAILURE_MESSAGE.backend_failure);
  }
}
