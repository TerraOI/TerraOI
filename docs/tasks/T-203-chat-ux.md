# T-203 Chat UX: expert picker, evidence panel, citation open, history

Lane: 1 · Week: 2 · Protected: no · Depends on: T-103, T-104, T-114, T-115 · Status: in progress (wyuinline, handed over from wyu610 by the owner on 2026-12-22; the [#682](https://github.com/TerraOI/TerraOI/issues/682) fix, no rating on an unsaved refusal, sent as a `withheld` event, merged as [#702](https://github.com/TerraOI/TerraOI/pull/702); [#659](https://github.com/TerraOI/TerraOI/issues/659) merged as #664 and #665; both halves of [#679](https://github.com/TerraOI/TerraOI/issues/679) merged as #742 and #722) — slice: history/resume and evidence panel; the expert picker merged as [#795](https://github.com/TerraOI/TerraOI/pull/795) with T-117 PR-8; open: the staging evidence for the citation open route: SQL [#568](https://github.com/TerraOI/TerraOI/pull/568), server library [#734](https://github.com/TerraOI/TerraOI/pull/734), then the route and its "Open source" button ([#296](https://github.com/TerraOI/TerraOI/issues/296) ruled 2026-12-05)
Plan refs: §9.1, §9.3, §4.4, §6.2, §8.2, §16 (chat and white-label rows); F17, F23, F24, F29 (picker half)

## Supervisor rulings to apply (2026-12-24)
[#556 ruling](https://github.com/TerraOI/TerraOI/issues/556), route half: `GET /api/evidence/[id]` writes one Worker log line for each refused open, `citation open refused` with a reason code and no ids. The database records each granted open (T-214). `[id]` is the citation's `chunkId`. Tests: `src/app/api/evidence/[id]/route.test.ts`.

[#681 ruling](https://github.com/TerraOI/TerraOI/issues/681#issuecomment-8039000759), screen half; the route half is in [T-104](./T-104-chat-skeleton.md).
- **Past 2,000 characters the chat screen shows the count and turns off Ask.** It never cuts pasted text, so the box has no `maxlength`.
- The page passes the limit to the panel, because the module that holds it is server code.
- **Tests first:** the screen keeps the full pasted text.

## Supervisor rulings to apply (2026-12-22)
[#679 ruling](https://github.com/TerraOI/TerraOI/issues/679#issuecomment-7965055529), reader half. These supersede anything below that disagrees. **Merged** as [#742](https://github.com/TerraOI/TerraOI/pull/742) on 2026-12-22, before [T-104](./T-104-chat-skeleton.md)'s migration ([#722](https://github.com/TerraOI/TerraOI/pull/722)) as ruled. This packet may edit `src/platform/chat/store.ts`, `transcript.ts` and their tests for it.
- **`store.ts` accepts `userMessageId`** on the history's run object, optional and nullable.
- **`transcriptTurns` places each answer after its own question.** Questions keep their `seq` order, and so do several answers to one question.
- **Every question with no answer gets the `unavailable` notice**, not only the last one. Accepted: a question still being answered in another tab shows it until a reload.
- **Fallback:** if any answer has no `userMessageId`, or names a question that is not in the history, the whole history keeps today's order and last-question notice. No answer is ever dropped.
- **Tests first:** stored order Q1, Q2, A2, A1 renders as Q1, A1, Q2, A2; an unanswered question between answered ones gets the notice; a history without the key renders as today; an answer with a null or unknown question id is still shown; a withheld answer stays under its own question as a notice.

## Supervisor rulings to apply (2026-12-05)
These supersede anything below that disagrees.
- **Citation open** ([#296 ruling](https://github.com/TerraOI/TerraOI/issues/296), [FAQ-0031](../FAQ.md)): `GET /api/evidence/[id]` calls T-214's `cite_source_object_v1` on every click and **streams** the object from Storage with the reader's own token. No URL is ever created, and no URL or object key reaches the browser or an answer row. Headers: `Content-Disposition: attachment` except allow-listed PDF and image types, which get `Content-Security-Policy: sandbox`; `X-Content-Type-Options: nosniff`; `Cache-Control: private, no-store`. A citation whose version is no longer readable and published (including a superseded one) shows its quote and locators, not the file. Opening it gives the same one sentence as a removed source or lost access, which does not say which of them it was: a separate "was replaced" message would tell somebody without access that the document exists ([#1078](https://github.com/TerraOI/TerraOI/issues/1078) ruling, 2026-12-28). The route PR records `Consumes:` on T-214's SQL PR.

## Goal
An employee chooses from **only their permitted** experts, reads an evidence panel showing locators,
freshness, unknowns and limitations, opens a citation through a stream re-authorized on every click,
and resumes their own conversation history — the same surface working in a mobile drawer without
leaking anything a later access change has taken away.

## Owns (may edit)
- `src/app/(tenant)/chat/` except `chat/feedback/` (T-302, [FAQ-0016](../FAQ.md)), `src/app/api/evidence/` (the citation access route, F24),
  `src/platform/chat/` (history loading, conversation listing)
- `src/components/chat/`, `src/components/citations/`, `src/components/tenant-shell/` (nav collapse)
- `src/platform/chat/*.test.ts`, `src/components/chat/*.test.ts`

## Must not edit
`src/contracts/` (answer, evidence and progress shapes are fixed by T-002),
`src/platform/retrieval/` (T-114), `src/platform/gateway/` (T-115/T-215),
`src/platform/knowledge/` (Lane 2 owns source state)

## Contract
[`ChatRequest`, `ProgressEvent`](../../src/contracts/chat.ts) and
[`Answer`, `Claim`, `EvidenceRef`](../../src/contracts/answer.ts);
[`OpaqueId`](../../src/contracts/keys.ts) is the only evidence reference a client may hold. F24
`openCitation` re-authorizes on every click and streams the object with the reader's own token; no URL is
ever created, and an `Answer` cannot represent one, so nothing durable is stored (plan §4.4, #296). F17 history comes from authorized server state.
Protocol: [docs/contracts/chat-protocol.md](../../docs/contracts/chat-protocol.md).

## Acceptance tests (write first)
- [x] positive: `src/platform/chat/conversation-list.test.ts` — history lists only the signed-in user's
      own conversations on this host; a second user on the same tenant sees none of them (§6.2)
      — 035: 92 (`:1392`), 94, 97 (another member and the admin see none), 55 (one person in two tenants sees this
      tenant's only); `conversation-list.test.ts:53`
- [x] positive: `src/app/api/evidence/[id]/route.test.ts` — opening citation [1] re-checks source
      access and streams the object (attachment or sandboxed, `nosniff`, `no-store`), and the persisted
      answer row stores **no** URL or object key
      — `route.test.ts:107` (asked on every click), `:88` (streamed with the reader's token, and the headers); every
      file type `stored-file.test.ts`; nothing stored 035: 69, 71, 72. Real Storage is a staging check
- [x] negative: same files — a conversation id from another tenant or another user gives no content: the chat
      page shows the notice it shows for an unknown id, and a question sent to it is a 403
      ([#459 ruling](https://github.com/TerraOI/TerraOI/issues/457#issuecomment-7466186623),
      [#1078](https://github.com/TerraOI/TerraOI/issues/1078)); an expert outside `TenantContext.permittedServiceKeys` is never listed and a forged
      `expertKey` is refused
      — 035: 57, 61, 79; `conversation-list.test.ts:67` (another person's, a malformed and an unknown id read the
      same); `forged-history.loopback.test.ts:493`, `http.test.ts:538` (403). Experts: `expert-picker.test.ts:48`, `http.test.ts:431`
- [x] failure: an earlier conversation whose expert is no longer offered says so and asks for a choice; the question
      goes to the expert the list shows, never to one it does not
      — `src/app/(tenant)/chat/page.test.tsx`, "an expert that is no longer offered"
- [x] negative: a citation whose source was revoked (T-213) or whose project membership was removed
      (T-214) is refused when opened, and the whole answer is withheld at read time, its text included
      ([#555 ruling](https://github.com/TerraOI/TerraOI/issues/555), 2026-12-23; for M1 this is what "marked for
      revalidation" means)
      — 038: 45, 47 (not opened); 129: 8-12 (project access removed), 16-19 (after `revoke_source_v1`); nothing in
      the page `chat-ux.test.tsx:132`
- [x] negative: `searching` with `retrievalMode: lexical_only` is shown as reduced search quality and
      `tier_changed` shows chain-position wording only — no provider name or record id reaches the DOM
      — `chat-ux.test.tsx:378`, `:411` (reduced quality), `:386` (position only), `:300`, `:327` (no provider name
      or record id in the page)
- [x] failure: a superseded version (quote and locators only, and one sentence for replaced, removed and no
      access), a forged evidence id, and an attachment still
      in `processing` each produce a safe state; the answer never claims an unread attachment was read
      — a replaced version: its file is not opened 038: 32-33, and the answer and its quote stay readable 129:
      15a-15b; no row gives the one `not_available` sentence `route.test.ts:114`
      ([#1078](https://github.com/TerraOI/TerraOI/issues/1078) ruling). Forged id: `route.test.ts:114`, 038: 39. Chat refuses every
      attachment for now: `envelope.test.ts:199`, `http.test.ts:323`

## Done evidence
`pnpm verify`; staging: on `company1-staging.terraoi.app` open a cited answer at a phone viewport
(drawer plus collapsed nav), open a citation on a published PDF and capture the fresh URL, then show
the same evidence id requested as a company2 user returns nothing.

## Out of scope
Feedback buttons and "Save as knowledge" (T-302), drafts and actions, exports and printed reports,
forms (T-301), Auto multi-expert orchestration beyond the picker (T-311), async runs (deferred).
