## 2026-12-31 — The AI dossier is written, and says what was not checked

**What was wrong.** "Generate AI dossier" on a property's due-diligence tab saved a request and nothing ever picked it up. The screen said "Queued for processing" for good. Coming back showed a fresh button, and each press left another request behind. Had it run, its environmental answer would have been wrong: it looked for wetlands and EPA sites under names the lookups don't use, so land with a mapped wetland, or with polluters nearby, would have come out "Clean".

**What changed.**
- Pressing the button starts the research. A press while one is being written returns that one, so nothing is paid for twice.
- The tab opens on the newest dossier with the date it was written, follows one in progress, and offers "Write a new dossier". Before, a finished one could not be found again.
- It is not marked done until its summary is saved. A run that breaks, or one cut off by a server restart (nothing written for 15 minutes), says it didn't finish and can be tried again. Requests stuck from before read the same way.
- Environmental reads what the lookups return: a wetland mapped at the pin, facilities on EPA's toxic release list, facilities in violation, and storage tanks nearby. It is "clean" only when flood, wetlands and EPA all answered. EPA is three services, and each one that is down counts: before the audit, two could be down and the land still read as clean. A silent one is named as not checked.
- A zoning record that names no zone, and area sales nobody answered for, count as not checked. Sales used to read "0 comparable sales found".
- The seller's phone and email are no longer copied into the dossier; nothing showed them. Two other routes that could start or rerun a dossier are gone, since no screen used them.
- When too much went unanswered, no score is shown: both scores count an unanswered check as a bad one. The summary then says so in plain words, without a model call.

**Proof.** The run is tested over a real database, from the press to the saved report: finished, broken, left behind, pressed twice, and nothing answered. The tab is tested as rendered. 23 deliberate breaks, all caught; four of them came with the audit's fix. The tests around the audit's fixes: 1018 passed. The tests around it: 1271 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The live lookups were not reached from here; the first real dossier on staging is worth reading. Without AI credit there it still finishes, with its own plain summary.
- Two presses in the same instant from two browsers could start two.
- Few parcels have a source for liens, tax status or zoning, so many dossiers will say "Not enough checked".
- `GET /api/due-diligence/dossier/:id/recommendation` works out a new recommendation on each call. No screen uses it.
