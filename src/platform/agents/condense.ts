import { maxDataClass, type DataClass } from "@/contracts/data-class";
import type { ProviderKey } from "@/contracts/keys";
import type { ClearanceMatrix } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import { callModelGateway, type AttemptRecord, type GatewayDeps, type GatewayRunAuditMeta } from "@/platform/gateway/call";
import { MAX_QUERY_CHARS } from "@/platform/retrieval/search-corpus";

/**
 * F30 `condenseQuery` — rewrite a follow-up into a standalone search query (plan §8.1 step 5).
 *
 * History is **injected** (F17 / Lane 1). This module never reads chat tables (T-104). Condensation
 * is a search rewrite only: the original question stays for composition; both strings are recorded.
 *
 * Data class (plan §6.2, §12.4; #616 ruling part 1): the prompt holds the follow-up and every
 * history turn, so the gateway call carries the highest class among them, and every result
 * reports the class of the `searchedQuery` it returns so a later step (query embedding) can
 * route on it.
 */

/** One F17 turn the asker is authorized to see. */
export type AuthorizedHistoryTurn = {
  role: "user" | "assistant";
  text: string;
  /** Must equal `TenantContext.userId` — another user's turn is refused, not rewritten. */
  conversationUserId: string;
  /** The stored message's data class (§6.2). */
  dataClass: DataClass;
};

export type CondenseExpertPolicy = {
  key: string;
  version: string;
  modelChains: { condense: readonly ProviderKey[] };
  limits: { maxOutputTokens: number; stageDeadlineMs: number };
};

export type CondenseInput = {
  context: TenantContext;
  runId: string;
  followUp: string;
  authorizedHistory: readonly AuthorizedHistoryTurn[];
  expert: CondenseExpertPolicy;
  /** The follow-up's own class; history turns carry theirs. */
  dataClass: DataClass;
  tenantPolicy?: Partial<ClearanceMatrix>;
  /** Required when `deps.runAudit` is bound: the gateway refuses a call that cannot name its run. */
  runAuditMeta?: GatewayRunAuditMeta;
};

export type CondenseSkipReason =
  | "unauthorized_history"
  | "unavailable"
  | "empty"
  | "oversized"
  | "invented_entity"
  | "scope_widened";

/** What the gateway tried, for the run audit: it appends only the attempts of a call that answered. */
export type CondenseAttempts = { attempts: readonly AttemptRecord[]; matrixRevision: number | null };

export type CondenseResult = CondenseAttempts & (
  | {
      status: "condensed";
      originalQuery: string;
      searchedQuery: string;
      /** Highest class of the follow-up and every history turn: the rewrite may quote any of them. */
      searchedQueryDataClass: DataClass;
      via: "model";
    }
  | {
      status: "skipped";
      originalQuery: string;
      /** Raw follow-up plus last authorized user turn when available (plan §8.1). */
      searchedQuery: string;
      /**
       * Highest class of the text actually in `searchedQuery`: the follow-up, plus the previous
       * user turn when it is the fallback. Turns that are not in the text do not raise it.
       */
      searchedQueryDataClass: DataClass;
      reason: CondenseSkipReason;
    }
);

export type CondenseDeps = GatewayDeps;

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** Synthetic fixture / equipment ids the model must not invent. */
const ENTITY_RE = /\bSYNTH-[A-Z0-9]+(?:-[A-Z0-9]+)+\b/g;

/** ~4 chars per token upper bound for the oversized guard (conservative), and never more than search accepts. */
function maxCharsForTokens(tokens: number): number {
  return Math.min(MAX_QUERY_CHARS, Math.max(32, tokens * 4));
}

function lastUserTurn(history: readonly AuthorizedHistoryTurn[]): AuthorizedHistoryTurn | null {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (turn?.role === "user") return turn;
  }
  return null;
}

/**
 * Fallback search: the follow-up, preceded by the last user turn in `history` when there is one and
 * search accepts the two together (#681).
 */
function skipped(
  followUp: { text: string; dataClass: DataClass },
  history: readonly AuthorizedHistoryTurn[],
  reason: CondenseSkipReason,
  made: CondenseAttempts,
): CondenseResult {
  const last = lastUserTurn(history);
  const prior = last !== null && last.text.length + 1 + followUp.text.length <= MAX_QUERY_CHARS ? last : null;
  return {
    ...made,
    status: "skipped",
    originalQuery: followUp.text,
    searchedQuery: prior === null ? followUp.text : `${prior.text}\n${followUp.text}`,
    searchedQueryDataClass:
      prior === null ? followUp.dataClass : maxDataClass([followUp.dataClass, prior.dataClass]),
    reason,
  };
}

function historyCorpus(history: readonly AuthorizedHistoryTurn[], followUp: string): string {
  return `${history.map((t) => t.text).join("\n")}\n${followUp}`;
}

function inventsEntity(condensed: string, allowedCorpus: string): boolean {
  const allowed = new Set(
    (allowedCorpus.match(ENTITY_RE) ?? []).map((token) => token.toUpperCase()),
  );
  for (const token of condensed.match(ENTITY_RE) ?? []) {
    if (!allowed.has(token.toUpperCase())) return true;
  }
  return false;
}

function widensProjectScope(
  condensed: string,
  allowedCorpus: string,
  permittedProjectIds: readonly string[],
): boolean {
  const permitted = new Set(permittedProjectIds.map((id) => id.toLowerCase()));
  const inCorpus = new Set(
    (allowedCorpus.match(UUID_RE) ?? []).map((id) => id.toLowerCase()),
  );
  for (const id of condensed.match(UUID_RE) ?? []) {
    const lower = id.toLowerCase();
    if (permitted.has(lower) || inCorpus.has(lower)) continue;
    return true;
  }
  return false;
}

/**
 * Rewrite `followUp` into a standalone search query using only authorized history.
 * Never feeds condensation into composition — callers keep `originalQuery` for that.
 */
export async function condenseQuery(
  input: CondenseInput,
  deps: CondenseDeps,
): Promise<CondenseResult> {
  const followUp = input.followUp.trim();
  const history = input.authorizedHistory;
  const asked = { text: followUp, dataClass: input.dataClass };

  for (const turn of history) {
    if (turn.conversationUserId !== input.context.userId) {
      // The fallback must not draw on refused history either: search with the follow-up alone
      // (supervisor round 1 on #266 — the prior-turn fallback leaked another user's text).
      return skipped(asked, [], "unauthorized_history", { attempts: [], matrixRevision: null });
    }
  }

  // The prompt below holds the follow-up and every turn, so the route is cleared for the highest
  // class among them, not for the follow-up alone (§6.2, §12.4).
  const promptDataClass = maxDataClass([input.dataClass, ...history.map((turn) => turn.dataClass)]);

  const gateway = await callModelGateway(
    {
      context: input.context,
      runId: input.runId,
      task: "condense",
      dataClass: promptDataClass,
      messages: [
        {
          role: "system",
          text: [
            "Rewrite the follow-up into one standalone search query.",
            "Use only the authorized history and the follow-up.",
            "Do not invent identifiers, project ids, collection ids, or fixture names.",
            "Reply with the query text only — no preamble.",
          ].join(" "),
        },
        {
          role: "user",
          text: [
            "Authorized history:",
            ...history.map((turn) => `${turn.role}: ${turn.text}`),
            "",
            `Follow-up: ${followUp}`,
          ].join("\n"),
        },
      ],
      maxOutputUnits: input.expert.limits.maxOutputTokens,
      callTimeoutMs: Math.min(10_000, input.expert.limits.stageDeadlineMs),
      stageDeadlineMs: input.expert.limits.stageDeadlineMs,
      chain: input.expert.modelChains.condense,
      tenantPolicy: input.tenantPolicy,
      runAuditMeta: input.runAuditMeta,
    },
    deps,
  );
  const made: CondenseAttempts = { attempts: gateway.attempts, matrixRevision: gateway.matrixRevision };

  if (!gateway.ok) {
    return skipped(asked, history, "unavailable", made);
  }

  const condensed = gateway.text.trim();
  if (condensed.length === 0) {
    return skipped(asked, history, "empty", made);
  }
  if (condensed.length > maxCharsForTokens(input.expert.limits.maxOutputTokens)) {
    return skipped(asked, history, "oversized", made);
  }

  const corpus = historyCorpus(history, followUp);
  if (inventsEntity(condensed, corpus)) {
    return skipped(asked, history, "invented_entity", made);
  }
  if (widensProjectScope(condensed, corpus, input.context.permittedProjectIds)) {
    return skipped(asked, history, "scope_widened", made);
  }

  return {
    ...made,
    status: "condensed",
    originalQuery: followUp,
    searchedQuery: condensed,
    searchedQueryDataClass: promptDataClass,
    via: "model",
  };
}
