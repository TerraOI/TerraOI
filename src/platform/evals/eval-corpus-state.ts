import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { withTenantRpc, type TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

const Reply = z.tuple([z.looseObject({ o_state: z.string().regex(/^[0-9a-f]{64}$/) })]);

export const EVAL_CORPUS_STATE_UNREADABLE = "eval corpus state: the documents could not be read";

/**
 * T-312 (#548): one code for the documents that a search of this service and these collections covers for
 * the eval user. Compare it within a run and drop it: two equal codes would say that two people can read the
 * same documents, so it is never stored, logged or shown.
 */
export async function readEvalCorpusState(
  context: TenantContext,
  accessToken: string,
  scope: { serviceKey: string; collectionIds: readonly string[] },
  dataApi: TenantRpcConfig,
): Promise<string> {
  const outcome = await withTenantRpc(
    context,
    "eval_corpus_state_v1",
    { p_service_key: scope.serviceKey, p_collection_ids: scope.collectionIds },
    accessToken,
    dataApi,
  );
  const reply = Reply.safeParse(outcome.ok ? outcome.data : undefined);
  if (!reply.success) throw new Error(EVAL_CORPUS_STATE_UNREADABLE);
  return reply.data[0].o_state;
}
