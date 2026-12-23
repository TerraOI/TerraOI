# Contracts

Prose contracts that complement the executable schemas in [`src/contracts/`](../../src/contracts/).
The schemas are the authority for shape; these files record the rules a shape cannot express —
who builds a value, what must be re-checked before use, and which plan section owns the decision.

| File | Covers | Functions |
|---|---|---|
| [tenancy-and-context.md](tenancy-and-context.md) | `TenantContext`, host normalization, the scoped-RPC and RLS predicate | F01–F05, F28 |
| [chat-protocol.md](chat-protocol.md) | Chat request, progress events, idempotency, verified-only delivery | F17, F21–F24, F29 |
| [chat-persistence.md](chat-persistence.md) | Chat tables, the scoped RPCs that write them, the delivery gate, what may never be stored | F17, F22–F24 |
| [model-chain.md](model-chain.md) | Cost-ordered chain, data-class clearance, pinned embeddings | F19–F22, F31, F37, F38 |
| [knowledge-and-jobs.md](knowledge-and-jobs.md) | Source lifecycle states, job payloads, parse leases, form templates | F08–F16, F32, F33 |
| [eval-case-format.md](eval-case-format.md) | Eval case files under `evals/`, evidence locators, refusal keys (ADR-0010) | F34–F36 |

Rules of use (plan §20.1, [COORDINATION.md §2–§3](../COORDINATION.md)):

1. A contract change is an ADR PR in [`docs/decisions/`](../decisions/) **plus** the schema
   change, approved by the supervisor. One contract change per PR.
2. The other lane asks for a change through a `needs-contract` issue; nobody edits files outside
   their lane to unblock themselves.
3. Anything here marked **proposed** becomes binding only when the schema and its tests merge.

## Keys

Ruling [#83](https://github.com/TerraOI/TerraOI/issues/83) and [ADR-0015](../decisions/0015-branded-service-and-expert-keys.md).
This is the one place that states the split; other contracts link here.

| Key | Type | Values | Names | Where it is on `main` |
|---|---|---|---|---|
| expert key | `ExpertKey` | `uav-expert`, `gpr-expert` | what runs: `expert_definitions.expert_key`, `evals/<expert-key>/`, `expertKey` in a chat request, a routing event and each eval case file | [`20261120218000_experts_and_prompts.sql:956`](../../supabase/migrations/20261120218000_experts_and_prompts.sql) (`'uav-expert', '1.0.0', 'uav-compliance'`) and `:986` (`'gpr-expert', '1.0.0', 'gpr'`) |
| service key | `ServiceKey` | `uav-compliance`, `gpr` | what a tenant is entitled to: `service_definitions.service_key`, `tenant_services`, `knowledge_collections.service_key`, `TenantContext.permittedServiceKeys`, a form template's `serviceKey` | the same rows' `service_key` column; the migration header (`:7-8`) cites #83 for the split |

Each expert definition links to its service through `expert_definitions.service_key`.

**The rule the types carry.** Both keys have one shape, `^[a-z0-9][a-z0-9-]{0,63}$`, so a value cannot
say which it is. [`keys.ts`](../../src/contracts/keys.ts) therefore gives each its own branded type: a
`ServiceKey` is not assignable to `ExpertKey`, the reverse fails too, and a bare string is neither.
[`keys.test.ts`](../../src/contracts/keys.test.ts) pins this, and `pnpm typecheck` fails if it stops
holding. A key comes from parsing (`ExpertKey.parse`, `ServiceKey.parse`, or a contract schema that
contains one). The brand exists only in the type: parsing checks the shape and nothing else, so it says
nothing about whether the key exists or whether the caller may use it. That is still SQL's (plan §4.1,
AGENTS.md §4.1).
