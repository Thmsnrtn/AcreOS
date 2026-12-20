## 2026-12-20 — An empty Pax reply is no longer charged as a delivered turn

**Lane:** cloud. **Branch:** `claude/pax-empty-reply-not-delivered-*`. **Draft PR**, never undrafted by me.

**What was wrong.** Two Pax turns replaced an empty model reply with a canned line and then settled the turn as **delivered**:
- `POST /api/properties/:id/analyze` substituted "I couldn't generate a response. Please try again."
- `POST /api/realtime/ask` (the command palette) substituted "I can help with that. Try exploring the relevant section."

On the credit lane, the customer paid for the apology.

**What changed.**
- Both routes now treat no reply text (null, empty, whitespace, or JSON without a `reply`) as an undelivered turn. That turn is refunded on the credit lane, writes no usage row, and the route answers 503 "Pax couldn't produce an answer this time. Try again."
- A palette reply that isn't JSON is still the model's own words and is delivered as before.
- The palette now clears the previous answer when a new question is asked, and shows the failure in an `role="alert"` line. Before, it fell back to the previous answer or the "Press Enter" hint.

**Proof.**
- `paxTurnsIncludedAreFree.test.ts`: four new cases on the real `/realtime/ask` with real funding. Three empty shapes are each refunded with no usage row; non-JSON text is delivered. 39/39 pass.
- New `paxPropertyAnalysisEmptyReply.test.ts`: the real analyze route. A real answer is delivered; three empty shapes are settled undelivered with a 503 and no canned text. 4/4 pass.
- Mutations 6/6 red: guard removed, settled delivered, and trim dropped, each on both routes.
- Neighbours: 45 files, 860 tests pass.

**Not tested.** The palette's new error line has no render test. Rendering `CommandPalette` needs its 27 imports and a keyboard open; the money path is tested on the server.
