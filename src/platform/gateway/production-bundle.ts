import type { ClearanceMatrix } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";
import type { RunAuditDbBinding } from "@/platform/audit/run-audit-sql";
import type { RunAuditStore } from "@/platform/audit/run-audit";
import type { BudgetGatewayEnv } from "@/platform/budgets/ledger-sql";

import type { FetchImpl } from "./adapters";
import type { GatewayEnv } from "./bundle";
import type { GatewayDeps } from "./call";
import type { ConfigDbBinding, ConfigSql } from "./health-config-db";

export interface GatewayBundleEnv extends GatewayEnv, BudgetGatewayEnv {
  TOI_LOCAL_BOX_BASE_URL?: string | undefined;
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID?: string | undefined;
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET?: string | undefined;
  TOI_WORKERS_AI_ACCOUNT_ID?: string | undefined;
  TOI_WORKERS_AI_TOKEN?: string | undefined;
  TOI_CLAUDE_API_KEY?: string | undefined;
  TOI_DEEPSEEK_API_KEY?: string | undefined;
  TOI_OPENROUTER_API_KEY?: string | undefined;
}
export interface ProductionGatewayBundle extends GatewayDeps {
  runAudit: RunAuditStore;
  tenantPolicy: Partial<ClearanceMatrix>;
}
export async function createProductionGatewayBundle(
  _env: GatewayBundleEnv,
  _context: TenantContext,
  _options: { runAuditDb: RunAuditDbBinding | null; openSql?: (binding: ConfigDbBinding) => ConfigSql; fetchImpl?: FetchImpl },
): Promise<ProductionGatewayBundle | null> {
  return null;
}
