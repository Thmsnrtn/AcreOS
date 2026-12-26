## 2026-12-21 — A failed Pax answer no longer uses one of the customer's messages

**Founder ruling 24 (2026-12-22, #1043):** a failed Pax answer does not consume one of the customer's messages.

## What was wrong

A plan includes a number of Pax messages a month. A message was counted before Pax answered and never given back. An error, an empty reply or a refusal for credits each used one up. The credit charge for a failed answer was already returned; the message was not.

Two more things came up on the way:

- **Many messages sent at once could pass the monthly limit together.** Each one read the count before the others had been added.
- **Stop never reached the server.** The page stopped listening, but Pax kept working and could still change records. The server listened for the request closing, and on our Node version that happens before it starts listening.

## What changed

**One function counts a message** (`countPaxMessage` in `server/services/paxMessageCount.ts`). It counts before the AI is asked, one at a time for each organization, and refuses at the limit. If nothing was delivered it sets that same row's quantity to 0. Nothing is deleted. Chat, streamed chat, lead follow-ups, campaign suggestions and the six document requests all use it.

| What happened | Uses a message |
|---|---|
| An answer, or part of one, reached the customer | Yes |
| A tool changed something, or filed something for approval, and then it failed | Yes |
| Error, empty answer, or connection lost before any of the answer | No |
| Stop before any of the answer, with nothing changed | No |
| Stop after some of the answer | Yes |
| Refused by the safety check, for credits, or because AI is paused | No |
| Campaign suggestions from the built-in rules, or a document list that is empty because the AI failed | No |

"Let me look that up" before a tool runs is not an answer.

- **An empty answer** is not charged credits either. The non-streamed chat route now says Pax couldn't produce an answer; it used to say "I processed your request."
- **Stop now works on the server.** Pax ends the turn when the customer presses Stop or loses the connection.
- **If giving the message back fails**, it is logged and the customer sees the original error, not a second one.
- **If the server dies mid-answer**, the message stays counted. Nothing sweeps these up.

## Proof

- `tests/unit/paxFailedAnswersAreFree.realdb.test.ts`: 33 cases through the real routes and database, with only the network stubbed. Ten turns at once with one message left: one answered, nine refused.
- `tests/unit/paxMessageCountPopulation.test.ts`: reads all of `server/`. A new place that counts a message must use the shared function and give it back on failure.
- 27 mutations, each red, each restored. The last removes the lock that makes simultaneous turns wait for each other.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- The founder's Solene chat (`server/routes-solene-chat.ts`, the POST that streams) listens for a hang-up the way Pax did, so its Stop is not heard either. Not changed. The live observations feed and the public parcel check are GETs with no body, and they do hear it.
- A trial's free AI allowance is still not returned when an answer fails. That is credits, not messages.
- When the AI fails, a document's risks and key terms come back as an empty list, which reads as "none found". It no longer uses a message, but the page still does not say it failed.
- Opening a document's risks, key terms or summary uses a message every time.
