# Chat page

An employee asks an expert and reads a checked answer with its evidence.

## Sub-features

- Conversation list and "New conversation".
- Asking a question, and getting it back when it was not accepted.
- The question length limit.
- Answer, evidence, rating, correction, "Save as knowledge".

## How to get to it (user POV)

`company1.terraoi.app` once signed in. Here, `/dev/chat?mode=powered|customer|terraoi`: the same components in the same shell, filled from fixtures. It exists only under `next dev`.

## Driving it with verify.mjs

`launch`, then `run chat`. Field `Question`; buttons `Ask`, `Useful`, `Incorrect`, `Suggest correction`, `Save as knowledge`.

Proof: the stored question, answer and evidence are shown; asking sends a real `POST /api/chat`, which answers 401 without a session, and the page says "Please sign in to continue.", returns the words to the box and leaves no pending turn; 20,000 characters disable `Ask`; a rating that was refused is not shown as chosen.

## Gotchas

- **A live answer is not covered.** The answer on screen is a fixture (`src/platform/chat/chat-fixtures.ts`); do not present it as one. The stream, verification and storage need staging.
- The status line is upper-cased by CSS. Compare it with `textContent`, not `text()`.
