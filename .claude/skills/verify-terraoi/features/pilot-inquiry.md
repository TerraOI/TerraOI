# Pilot inquiry form

A prospect asks for a pilot. The server checks the form, then the visitor, then stores the inquiry.

## Sub-features

- Field errors from the server, shown beside each field, with focus on the first one.
- Refusal when the visitor check fails, keeping what was typed.
- Confirmation: "Thanks. We'll reply by email."

## How to get to it (user POV)

`terraoi.app`, "Talk to us about a pilot".

## Driving it with verify.mjs

`launch --host terraoi.app`, then `run pilot-inquiry`. Fields `Name`, `Work email`, `Company`; checkboxes `GPR` and `I have read the privacy notice.`; button `Send inquiry`.

Proof: an empty form gets a 400 from `/api/pilot-inquiry` and five field messages; a complete one gets "Verification failed. Try again.", with the fields kept.

## Gotchas

- **The confirmation is not covered.** It needs a Turnstile secret and the `INQUIRY_DB` database. The journey checks that without them the form never claims success.
- Wait for `[verification stand-in]` before sending. Until then the form says "Complete the verification check, then send." and makes no request.
