## 2026-12-21 — The out-of-credit alert covers voice and names the right account

Written 2026-12-26. #1677 made running out of AI credit reach the founder. Its
audit left three gaps, and all three would have cost customers time.

**What was wrong**

- **Voice.** Speech to text posts to OpenAI directly, on its own account. When
  that account ran dry, voice input and call transcripts stopped for everybody
  and nobody was told. The check that lists every model call looked for SDK
  calls, so it could not see this one.
- **The wrong account.** The app's embeddings go through the OpenRouter client,
  but a refusal was reported as "openai". The founder would have topped up the
  wrong account while Pax stayed down.
- **Anthropic.** It answers an empty balance with a 400 and a sentence, not a
  402, so it never counted.

**What changed**

- `server/services/audioTranscription.ts` reports the refusal, and the alert says
  that voice input is stopping, not Pax.
- `server/services/aiProviderCredit.ts`: `accountOf(client)` names the account the
  client bills, and Anthropic's sentence counts. Any other 400 still doesn't.

**Proof.** `tests/unit/aiCreditRunsOut.realdb.test.ts` drives each path with a
stubbed provider answer. Seven breaks (report removed, voice wording, error code
dropped, Anthropic's sentence ignored, every 400 counted, wrong account, wrong
address match) each turned it red. The list of files that call a model now also
reads provider addresses, so a call made without an SDK is in it.

`npm run check`: rc 0

**Left open**

- There is still no warning BEFORE an account runs out. Auto top-up at the
  provider is the real cure, and it is the founder's to switch on.
- The founder's own chat and ad pictures don't raise the alert: the founder
  reads the refusal on the spot.
- `server/routes-ai.ts` imports `getOrCreateConversation` and does not use it.
  Dropping it leaves the function used only by its own file and a privacy test,
  which the reachability gate counts, so it stays for now.
