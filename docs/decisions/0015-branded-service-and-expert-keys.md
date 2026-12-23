# ADR-0015 Branded ServiceKey and ExpertKey

Status: **accepted** — the owner's decision, given in chat on 2026-12-22 and recorded on [#701](https://github.com/TerraOI/TerraOI/pull/701#issuecomment-7965184332), including the two choices beyond ruling #83 (no cast helper; later moving plain-string key fields to these types needs no new ADR) · Date: 2026-12-22 · Deciders: supervisor ([#83](https://github.com/TerraOI/TerraOI/issues/83) ruling, 2026-11-09; acceptance 2026-12-22); wyu610 (implementation)
Plan refs: §6.1 (service and expert definitions), §14.1 (eval cases); [#83](https://github.com/TerraOI/TerraOI/issues/83), [#444](https://github.com/TerraOI/TerraOI/issues/444)

## Context

Ruling #83 (option 1) split two kinds of key that had been used interchangeably:

- an **expert key** names what runs (`uav-expert`, `gpr-expert`: `expert_definitions.expert_key`, `evals/<expert-key>/`);
- a **service key** names what a tenant is entitled to (`uav-compliance`, `gpr`: `service_definitions.service_key`, `tenant_services`, `knowledge_collections.service_key`).

The data side is on `main`: `20261120218000_experts_and_prompts.sql` seeds the two as different columns. The
types are not. `src/contracts/keys.ts` defined `ServiceKey` and `ExpertKey` as the same Zod regex, so each
type accepted the other's values, and code that passed a service key where an expert key belongs compiled.
The split was also restated in `docs/contracts/eval-case-format.md` (Blank 1) instead of in one place.

## Decision

1. **Two branded types.** `ServiceKey` and `ExpertKey` keep their shared shape,
   `^[a-z0-9][a-z0-9-]{0,63}$`, and each gets a Zod brand (`.brand<"ServiceKey">()`,
   `.brand<"ExpertKey">()`). Neither is assignable to the other, and a bare string is assignable to
   neither. Every contract schema that already used them (`chat.ts`, `eval-case.ts`,
   `expert-definition.ts`, `form-template.ts`, `tenant-context.ts`) now yields the branded type on parse,
   with no field renamed and no wire format changed.
2. **A key comes from parsing.** Code gets one from `ExpertKey.parse` / `ServiceKey.parse` or from a
   contract schema that contains one. There is no unchecked cast helper. Production code on `main` already
   parsed at every boundary, so only fixtures change.
3. **The brand is type-only.** Parsing checks the shape and adds nothing at run time: values, JSON and
   database rows are unchanged. A parsed key is not evidence that the key exists or that the caller may use
   it; that stays with SQL and `TenantContext` (plan §4.1, AGENTS.md §4.1).
4. **One Keys section.** `docs/contracts/README.md` states the split once. `eval-case-format.md` links to
   it.
5. **A type test.** `src/contracts/keys.test.ts` uses `@ts-expect-error` for each wrong assignment
   (service to expert, expert to service, string to each), so `pnpm typecheck` fails if the types
   collapse again.

## Consequences

- Fixtures and tests that wrote a key as a string literal parse it instead: about 45 lines in 17 files.
  Seven are Lane 2 eval tests (`src/platform/evals/`); ten are Lane 1 test and fixture files (chat, forms,
  tenancy). That is the cross-lane touch #444 expected; no production logic changes in either lane.
- A test that needs a malformed key on purpose cannot parse it, so it casts at that line. There is one
  such test, the empty and blank service keys in `src/platform/chat/search.test.ts`. Production code has
  no cast.
- A future field that holds one of these keys should use the branded schema, not `z.string()`. Fields that
  still read a key as a plain string (for example `StoredConversation.expertKey` in
  `src/platform/chat/store.ts`) keep working; tightening them is additive and needs no new ADR.
- An eval case *file* is still checked at run time by shape only, so a file that uses a service key as its
  `expertKey` passes the schema; the folder-name rule in `eval-case-format.md` §2 is what catches it.

## Alternatives considered

- **Different regexes** (for example, require an `-expert` suffix on expert keys). Rejected: it would
  constrain future key names, and the regex is about input hygiene, not meaning.
- **A `ServiceKey.unsafe(...)` / `asExpertKey(...)` cast helper** for fixtures. Rejected: it would be the
  easy path in production code too, and it skips the shape check. Parsing costs one call.
- **Leave the types alone and rely on naming.** Rejected by #83, which asked for the types to carry the
  split.
