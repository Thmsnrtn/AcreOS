## 2027-01-01 — A mailing caught by a restart carries on where it stopped

**What was wrong.** The mail sender claimed up to fifty due mailings at once and saved a mailing's pieces only when all of it was done. Every release restarts the worker. Whatever it had claimed then read "leaving now" for good: never picked up, not cancellable, no refund, and nobody was told. One of those mailings could be half printed, with no record of which half. The worker also did not wait for the sender before it stopped.

**What changed.**
- Mailings are claimed one at a time, so a restart leaves the others waiting in line as they were.
- Each piece is marked just before it is handed to the printer and saved as sent as soon as the printer accepts it. This holds for both printers that can send, Lob and PostGrid.
- A mailing nobody has worked on for 15 minutes is taken over, and only the pieces that never left are sent.
- A worker told to stop finishes the piece in hand and lets go of the mailing, and the next worker carries on at once. It also waits for jobs on their own timer and starts no new ones.
- The one piece whose answer was lost is never sent again on a guess. A letter's answer is looked up in the once-only record. Anything still unknown is not resent and not refunded, and the team is told the mailing was interrupted and how many pieces may or may not have been mailed.
- Refunds add up across the restart: people who opted out before and after it, and pieces the printer refused, are each given back once.
- A mailing stuck from before this change is closed a day after it was due, as "may or may not have been mailed". Nothing in it is printed again.
- Two new columns, `mail_shipments.sending_since` and `mail_shipment_pieces.handed_over_at` (migration 0340).

**Proof.** `mailSurvivesARestart.realdb.test.ts` cuts the real sender off mid-mailing and runs it again: part-way, twice, on the last piece, with a refusal, with opt-outs, on a stop signal, and with the first worker waking up late. `jobLeasesAreRenewed.test.ts` covers stopping. 28 deliberate breaks were each caught by a test. The tests around it: 2857 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Not tried against a real printer.
- PostGrid keeps no once-only record here, so a PostGrid letter cut off mid-answer counts as unknown.
- A return address, piece size or printer account that changed during the restart applies to the pieces sent after it.
