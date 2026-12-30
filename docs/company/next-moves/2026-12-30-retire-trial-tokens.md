## 2026-12-30 — Trial tokens are retired

**What was wrong.** Every account was given 5 "trial tokens" to try actions above its plan. No screen could spend one, so they did nothing. Pax's page still read them to decide how to show a suggestion.

**What changed.** The founder decided on 2026-12-30 to retire them.

- The code that counted and spent tokens is gone, with `GET /api/assistant/trial-tokens`, which no screen called.
- `POST /api/assistant/execute` no longer takes `useTrialToken`. An action above the account's plan is refused, as it already was for a request without a token.
- Pax's suggestions behave as before: clicking one puts it in the message box. The hidden "Upgrade required" branch is removed, because the chat never checked a plan for them.

**Proof.** The page's own test renders a suggestion above the account's plan and checks that it lands in the message box, with no message about tokens or an upgrade. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The two columns, `trial_tokens` and `trial_tokens_granted_at`, stay in the database, unused. Dropping them is a deletion, so it needs the founder's own yes.
