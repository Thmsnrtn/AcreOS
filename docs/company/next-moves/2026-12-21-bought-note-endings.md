## 2026-12-21 — A bought note can be modified, sold, foreclosed or written off, and its paid-through date corrected

**Session:** cloud lane, hunt finding N4. **Branch:** `claude/note-endings`, built on #1672 (a bounced payment on a bought note is owed again), which lands first.

## What was wrong

An investor who bought a note had no way to tell the app that its story had changed.

- **Modified.** Closing a loss-mit case as "Modified" closed the case and changed nothing on the note. A $60,000 balance cut from 9% to 5% still quoted $443.84 for 30 days' interest. It should be $246.58.
- **Foreclosed or written off.** There was no such status. The note went on aging as "default" and stayed in the live book's totals.
- **Sold.** The status existed; no screen could set it.
- **Paid-through date wrong or missing.** The note page said "Set this note's paid-through date". Nothing on the page did that.

## What changed

- **One list says when a bought note is over:** `shared/notes/acquiredNoteStatus.ts` (paid off, sold, foreclosed, written off). Every reader asks it. `boughtNoteEndedStatuses.test.ts` fails on a hand-typed copy.
- **Closing a case changes the note in the same transaction.** Foreclosure and deed-in-lieu make it foreclosed. Charge-off and short sale make it written off. The case keeps which one it was. "Modified" asks for the new terms and keeps the old ones in the note's history.
- **Dates use the organization's own day.** An ending recorded at 9 pm in New York is dated that day, not the next one.
- **A new rate starts on the day interest is paid up to, and no other day.** A note holds one rate, so a later start would reprice days that belong to the old one. The refusal names the day and says to record the payment first.
- **New card on the note page:** correct the paid-through date (with a reason), mark sold (price optional, shown as "not recorded" when unknown), and reopen an ended note. The status is always worked out from the date, never picked.
- **Ended notes:** no aging, late-fee advisory, statements, insurance or escrow reminders, and no payoff quote or letter (a paid-off note still quotes zero). The balance stays as history.
- **Form 1098** keeps ended notes, and still counts a modified note's earlier installments at their old date and amount.
- **Tape import** accepts "foreclosed", "REO", "deed in lieu", "charged off" and "written off". "In foreclosure" and "short sale" may still be under way, so they are refused and the investor picks.
- The three new routes work for a paused account, like the other steps that keep a held note's record right.

## Proof

- New: `boughtNoteEndings.realdb` (23 tests, real routes and database), `boughtNoteEndingsUi` (10, real components), `boughtNoteEndedStatuses` (14, every source file). Added cases in `form1098Batch`, `noteTapeGolden`, `subscriptionPauseGate`.
- 27 mutations, one behaviour each (ending not applied, terms not written, rate start not checked, tenant predicate dropped, a hand-typed list added, and so on): all went red.
- 133 neighbour test files that read notes, plus the 31 gate files, pass. `acquiredNotesDeletedOnlyByErasure` sits at its 30-second limit with or without this change (its Clear data query is slow by itself); that is fixed separately.

`npm run check`: rc 0

## Left open

- **For a qualified reviewer:** what a lender must send or file after a foreclosure, deed-in-lieu, short sale or charge-off (deficiency, Forms 1099-A and 1099-C, a last statement after charge-off). The app says nothing about these and produces none of them.
- A modification that adds missed interest to the balance is not recorded; the form does not ask for a new balance. The balloon date is not asked for either.
- The carried book (`notes`, `PUT /api/notes/:id`) has a similar gap: its status is picked by hand.
- `server/ai/supportAgent.ts` does not offer "written off" as a filter word yet (that file was off limits here).
- Money that arrives after a note ended needs the note reopened first, as for a sold note today.
