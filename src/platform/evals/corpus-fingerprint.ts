import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { withTenantRpc, type TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

export const CORPUS_FINGERPRINT_FAILED = "eval run: the state of the documents could not be read";

const Rows = z.array(z.object({ o_fingerprint: z.string().regex(/^[0-9a-f]{64}$/) })).length(1);

/**
 * T-312 (#548): a hash that stands for the documents this user can search in an expert's collections. Two equal ones
 * would show that two people can read the same documents, so it is compared in memory and never stored, logged or shown.
 */
export async function readCorpusFingerprint(
  context: TenantContext,
  accessToken: string,
  scope: { serviceKey: string; collectionIds: readonly string[] },
  dataApi: TenantRpcConfig,
): Promise<string> {
  const args = { p_service_key: scope.serviceKey, p_collection_ids: [...scope.collectionIds] };
  const outcome = await withTenantRpc(context, "corpus_fingerprint_v1", args, accessToken, dataApi);
  const rows = Rows.safeParse(outcome.ok ? outcome.data : undefined);
  const row = rows.data?.[0];
  if (row === undefined) throw new Error(CORPUS_FINGERPRINT_FAILED);
  return row.o_fingerprint;
}
