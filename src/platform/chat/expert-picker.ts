import type { TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/agents/list-authorized-experts";

import type { ExpertCatalog } from "./deps";
import { createChatExpertCatalog } from "./expert-catalog";
import { chatPostgrestBase } from "./postgrest-base";

/**
 * The `/chat` picker's data (T-117 PR-8, #297 D-11(a)): the experts this employee may choose, as a
 * key and a label. T-203 renders them.
 *
 * - **Two checks, as a chat turn makes them.** The catalog reads the grants with the employee's own
 *   token (published releases only, #297 D-5); then each grant's service must be one the page's
 *   `TenantContext` permits (FAQ-0022). The list is never derived from the grant rows alone.
 * - **The organisation comes only from `TenantContext`.** Nothing here takes a tenant, a host or an
 *   expert key from the request.
 * - **A list that cannot be read is an empty picker.** The page has no expert to offer, and the
 *   reason (an RPC name, a status, a SQLSTATE) goes nowhere. The picker is a convenience: `/api/chat`
 *   makes both checks again on every turn, so an expert missing here is never one wrongly allowed.
 * - **Only a key and a label leave this module.** No service key, version, binding or model chain.
 */

export interface ExpertPickerItem {
  key: string;
  label: string;
}

/**
 * PROVISIONAL (#793): `list_authorized_experts_v1` returns no display name and no ruling names a
 * source for one, so the two seeded experts are named here and any other key is shown as it is.
 * Replace this map with the ruled source; nothing else reads it.
 */
const SEEDED_EXPERT_LABELS: ReadonlyMap<string, string> = new Map([
  ["uav-expert", "UAV compliance and operations"],
  ["gpr-expert", "Ground-penetrating radar (GPR)"],
]);

export function expertLabel(expertKey: string): string {
  return SEEDED_EXPERT_LABELS.get(expertKey) ?? expertKey;
}

/**
 * The page-side catalog: PR-3a's registry catalog, bound to the token `readChatPageState` returned.
 * `SUPABASE_URL` is the project root (R-5), as in `chatHistoryStore`.
 */
export function chatPickerCatalog(
  accessToken: string | null,
  env: { SUPABASE_URL?: string | undefined; SUPABASE_ANON_KEY?: string | undefined },
  fetchImpl?: FetchImpl,
): ExpertCatalog {
  return createChatExpertCatalog(
    { accessToken },
    {
      postgrestBaseUrl: chatPostgrestBase(env),
      publishableKey: env.SUPABASE_ANON_KEY,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    },
  );
}

export async function readExpertPicker(catalog: ExpertCatalog, context: TenantContext): Promise<ExpertPickerItem[]> {
  let grants: Awaited<ReturnType<ExpertCatalog["grants"]>>;
  try {
    grants = await catalog.grants(context);
  } catch {
    return [];
  }

  const permitted: readonly string[] = context.permittedServiceKeys;
  const items = new Map<string, ExpertPickerItem>();
  for (const grant of grants) {
    if (!permitted.includes(grant.serviceKey)) continue;
    items.set(grant.expertKey, { key: grant.expertKey, label: expertLabel(grant.expertKey) });
  }
  return [...items.values()].sort((a, b) => a.label.localeCompare(b.label, "en") || a.key.localeCompare(b.key, "en"));
}
