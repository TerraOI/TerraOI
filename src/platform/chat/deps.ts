import type { TenantContext } from "@/contracts/tenant-context";
import type { DataClass } from "@/contracts/data-class";
import type { ServiceKey } from "@/contracts/keys";
import type { ClearanceMatrix } from "@/contracts/provider-route";
import type { GatewayConfiguration } from "@/platform/gateway/config";
import type { GatewayDeps, MeterPort } from "@/platform/gateway/call";
import type { HealthWriter } from "@/platform/gateway/circuit";
import type { HealthReader } from "@/platform/gateway/route";
import type { EvidencePackEntry } from "@/platform/agents/compose";
import type { RunAuditStore } from "@/platform/audit/run-audit";

/**
 * The seams `run-chat.ts` dials. Chat needs three things other packets own: a persistence store
 * (`store.ts`), an expert registry (`expert-catalog.ts` over `list_authorized_experts_v1`) and a corpus
 * search (`search.ts` over the query planner). This module states the ports only. Each implementation
 * refuses, without dialling anything, when a part it needs is missing, and a degraded search is stated
 * rather than hidden (plan §8.1).
 */

/** The plan §8.2 diagnostics vocabulary for a search that returned nothing, kept closed. */
export type RetrievalDiagnostics =
  | "ok"
  | "no_accessible_evidence"
  | "coverage_unknown"
  | "historical_gap"
  | "index_unavailable"
  | "backend_failure"
  /** A binding, the service or the release's collections are missing: nothing was dialled. */
  | "not_wired";

export interface RetrievalOutcome {
  /** The evidence an answer may be built from, already limited to what this caller may read. */
  packs: readonly EvidencePackEntry[];
  /** Embedding-index generations the packs came from (§9.4 staleness, F15). */
  corpusGenerations: number[];
  /** The degraded lane is labelled, never silently taken (§8.1). */
  mode: "hybrid" | "lexical_only";
  diagnostics: RetrievalDiagnostics;
}

export interface CorpusSearch {
  search(input: {
    context: TenantContext;
    question: string;
    /** What to search for in place of a follow-up question's own words (T-216). */
    searchedQuery?: string;
    serviceKey: ServiceKey;
    projectId: string | null;
    /** The resolved release's collection bindings (D-13). Empty is refused, never "every collection". */
    collectionIds: readonly string[];
  }): Promise<RetrievalOutcome>;
}

/** An expert this employee may use, with the service that licenses it and any project narrowing. */
export interface ExpertGrant {
  expertKey: string;
  /** The tenant's pinned release (`tenant_experts.expert_version`). No other version is ever loaded. */
  expertVersion: string;
  serviceKey: ServiceKey;
  /** Empty means "any project this caller may see"; a list narrows to those project ids. */
  projectIds: readonly string[];
}

/**
 * The permission-to-use-an-expert read (plan §10.1:284: the grant table belongs to T-102c's
 * `expert_grants`). An empty list is the fail-closed answer: no expert, no run (§9.4 F08).
 */
export interface ExpertCatalog {
  grants(context: TenantContext): Promise<readonly ExpertGrant[]>;
}

/**
 * Everything the gateway needs for one request (#297 D-12). Production gets it from T-116's
 * `createProductionGatewayBundle`; chat never assembles one, and nothing a request says is in it.
 * `null` means unbound, and an unbound gateway is an `unavailable` answer, not a direct provider call
 * (AGENTS.md §4.3: all model calls go through the gateway or nowhere).
 */
export interface GatewayBundle {
  config: GatewayConfiguration;
  /**
   * The registry the gateway reads (`GatewayDeps["adapters"]` — `get` and `has`), not the routing
   * packet's narrower `AdapterRegistry` (`has` only): the bundle is handed straight to
   * `composeAnswer`, and a `Map<ProviderKey, ProviderAdapter>` satisfies both.
   */
  adapters: GatewayDeps["adapters"];
  health: HealthReader & HealthWriter;
  meter: MeterPort;
  /** #297 D-14: the provider kill switch, read by the gateway on every call (plan §17.1). */
  providerSwitches: GatewayDeps["providerSwitches"];
  /** The tenant's stored provider policy, given to every gateway call of the run (#297 D-8). It only narrows. */
  tenantPolicy: ClearanceMatrix;
  /**
   * #297 D-9: the run audit. The gateway appends each call's attempts to it, and chat makes the one
   * commit before the answer is stored. Production binds the durable store (T-313), never the
   * in-memory one.
   */
  runAudit: RunAuditStore;
}

/** The closed set of refusal reasons the chat surface may render. No free-text reason travels. */
export type ChatRefusalKey =
  | "no_evidence"
  | "out_of_scope"
  | "expert_not_permitted"
  | "withheld"
  | "unavailable";

/** A refusal the caller renders; `key` is closed so the UI never shows a reason string we did not write. */
export interface RefusalNotice {
  key: ChatRefusalKey;
  /** Employee-visible text, from the expert's own refusal template where one exists. */
  message: string;
}

/** The data class an employee's own question carries when nothing else raises it (§6.2 floor). */
export const QUESTION_DATA_CLASS: DataClass = "internal";

/**
 * What the pre-delivery re-check reads, just before an answer is persisted as delivered (plan §9.4;
 * T-214 `policyRevision` bump, T-304 tenant switch). The run's starting revision is
 * `context.policyRevision`; anything else here is a change made while the run was in flight.
 *
 * `tenantOn` is the tenant kill switch (§17.1): the scoped read opens with `set_tenant_scope`, which
 * grants nothing for a suspended tenant, so a successful read implies an active tenant and a refused
 * one is a read failure. The switch-state RPCs in `toi_control` are control-plane only and are not
 * callable by the app role.
 */
export interface PreDeliveryState {
  policyRevision: number;
  tenantOn: boolean;
}

/** Throws when the state cannot be read; the caller treats a throw as "withhold" (fail closed). */
export type PreDeliveryRecheck = (context: TenantContext) => Promise<PreDeliveryState>;
