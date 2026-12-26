import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { checkReleaseRow, createReleaseCall, EXPERT_RELEASE_ROW_MALFORMED } from "@/platform/agents/expert-release-db";
import { parseExpertDefinitionRow } from "@/platform/agents/registry";
import type { ExpertAccess } from "@/platform/chat/experts";
import type { ConfigDbDeps } from "@/platform/gateway/health-config-db";
import { withTenantRpc, type TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

/**
 * T-312 (#548): reads one named release that is not published yet, for an eval run only.
 *
 * `open_eval_expert_release_v1` runs with the eval user's own token. The database checks that the user is
 * an active member who may record eval runs, and returns a one-time ticket. CONFIG_DB then exchanges the
 * ticket for the release. The user never receives the prompt or the model chains. CONFIG_DB cannot tell who
 * the user is, so it takes only the ticket.
 *
 * `null` means refused, with no reason given. A failed or malformed read throws a fixed message. The prompt,
 * the chains and the ticket never reach a log or an error (FAQ-0021). Chat must not use this module.
 */
export type LoadEvalRelease = (
  context: TenantContext,
  accessToken: string,
  release: { expertKey: string; expertVersion: string },
) => Promise<Extract<ExpertAccess, { ok: true }> | null>;

export const EVAL_RELEASE_OPEN_FAILED = "eval release: the release could not be opened";

/** Returns `null` when CONFIG_DB is unbound. */
export function createEvalReleaseReader(dataApi: TenantRpcConfig, configDb: ConfigDbDeps): LoadEvalRelease | null {
  const callFunction = createReleaseCall(configDb);
  if (callFunction === null) return null;

  return async (context, accessToken, { expertKey, expertVersion }) => {
    const opened = await withTenantRpc(
      context,
      "open_eval_expert_release_v1",
      { p_expert_key: expertKey, p_expert_version: expertVersion },
      accessToken,
      dataApi,
    );
    if (!opened.ok && opened.kind === "tenancy") return null;
    const ticket = z.uuid().safeParse(opened.ok ? opened.data : undefined);
    if (!ticket.success) throw new Error(EVAL_RELEASE_OPEN_FAILED);

    const rows = await callFunction(
      (sql) => sql`select * from gateway_config.load_eval_expert_release_v1(${ticket.data}::uuid)`,
    );
    try {
      const row = await checkReleaseRow({ organisationId: context.organisationId, expertKey, expertVersion }, rows);
      if (row === null) return null;
      const { definition, status } = parseExpertDefinitionRow(row, row.collection_bindings);
      if (status !== "registered") throw new Error(EXPERT_RELEASE_ROW_MALFORMED);
      // The context is the source of the services this user may use (FAQ-0022).
      if (!context.permittedServiceKeys.includes(definition.serviceKey)) return null;
      return { ok: true, expert: definition, instruction: row.prompt_body, serviceKey: definition.serviceKey, projectId: null };
    } catch {
      // Zod's text can quote the row.
      throw new Error(EXPERT_RELEASE_ROW_MALFORMED);
    }
  };
}
