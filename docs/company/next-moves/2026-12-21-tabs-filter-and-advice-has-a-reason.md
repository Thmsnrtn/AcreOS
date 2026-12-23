## 2026-12-21 — Task tabs filter, and advice says what it rests on

### What was wrong

- **Tasks:** the Overdue, Today and This week tabs, and the status and priority filters, asked for an address that does not exist and showed an error. Asked correctly, the server took no notice of the tab and answered with every task.
- **Lead email and message routes:** replying, reading a thread, marking as read and analysing a message did not first check that the lead belongs to the caller's organization.
- **⌘K:** moving a deal to Accepted or Closed sent the stage alone, so the deal closed with no agreed price. A refusal was replaced by a general message.
- **"Strong buy" with no price behind it:** the county text, the parcel report, the SWOT report and the due diligence dossier could each advise buying, and none of them compares a price with sales. Blank fields counted as neutral, good or bad facts.
- **Bulk close:** closing deals from the list recorded no agent commission. Closing the same deal by itself did.
- **Timelines:** "by" was followed by an internal account id.

### What changed

- `GET /api/tasks` takes `overdue=true` and `due_date=today|week`, using the organization's own day and the same "open task" rule as the counts on Today. This week is today and the six days after it. The page shows the count of the list it is showing, and links to `/tasks?overdue=true` open that tab. The page has no paging: the server returns the whole list.
- The lead email and message routes answer "not found" for a lead outside the organization, before anything is sent or stored. Mark as read only touches the named lead's emails.
- ⌘K uses the same price dialog and the same update as the deal page. A refusal is shown in the server's words and the typed price stays. In the founder console, whose size budget is full, a move to Accepted or Closed opens the deal instead, where the price is asked. The dialog's amount reader moved to `shared/lifecycle/dealAmount.ts`: from its old file it brought all of zod (72 KB) into the founder build, 2,227 KB against a limit of 2,155. It is 2,151 KB now.
- None of the four texts says "buy" any more. Each says what was measured and what is unknown, for example "3 of 5 measured county signals are favourable: ...". A check with no answer earns no points. When a dossier check has no answer and no problem was found, it reads "Not enough checked"; otherwise good findings read "Price not checked". Dossiers saved earlier as "buy" read "Price not checked". The due diligence panel's "Strong buy" and "Buy" badges are gone. Stored parcel reports are worked out again.
- One function, `server/services/dealCloseCommission.ts`, records the commission for every close. The bulk path calls it once per deal it closed, after the move is saved, as the single close does. Repeating the request adds nothing. Undoing a bulk close takes the unpaid commission back. Closing again keeps what was already paid.
- Timelines and the activity feed show the teammate's name (or email), and leave "by" out when the person is gone. The task form's assignee list had the same fault and shows names too.

### Proof

- New tests, 39 in all: `dailyRoutesAnswerWhatWasAsked.realdb` (14, the real routes on a real database), `tabsNamesAndPaletteMoves` (11, the real pages), `adviceHasAReason` (14).
- 21 mutations, each putting one old behaviour back. All 21 turned a test red and were restored. One (recording again for a deal already closed) survived at first, because the test could not tell; the test now changes the rates before the repeat, and it goes red.
- Existing tests for deals, closing, commissions, tasks, inbox, dossiers and the source gates pass. Three tests pinned where the commission code lives and now read its new file.
- Baseline lowered: one entry removed from the organization-scope lint's list, because its query is now scoped.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- A dossier summary saved as text before today may still contain the word BUY.
- `server/services/dataIntelligenceEngine.ts` still has a "STRONG_BUY" score behind an API that no screen calls.
- A deal closed by Pax, a workflow or the title closing records no commission.
- Commission records are one stored list per organization with no lock, so two closes at the same moment can overwrite each other. This was so before.
- `skip-tracing.tsx` prints an account id in its attestation file, and `comment-thread.tsx` would print one but is not on any page.
- ⌘K links to `/deals?action=close-won` and `/tasks?action=new`, which nothing reads.
