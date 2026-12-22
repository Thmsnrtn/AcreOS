## 2026-12-20 — Note figures read the open notes (founder ruling 5, the residue)

Cloud lane. Branch `claude/note-figures-open-population-*`, draft PR. Follow-up to `2026-12-20-notes-one-rule-everywhere.md`, whose list of figure readers still counting stored `active` only is closed here.

## The rule

Founder ruling 2026-12-20, item 5, says `classifyNote` decides what a note is, everywhere.
- The population is the OPEN notes: stored `active` or `delinquent`.
- A note is late when `classifyNote` calls it late.

A reader that narrows to stored `active` drops every stored-`delinquent` note. That is the note the operator most needs to see, and it leaves the count, the balance, the monthly figure and the late count.

## What changed

- New `server/storage/openNotes.ts` defines `openNote()`, the SQL form of `OPEN_NOTE_STATUSES`. The test pins it to that list, so it cannot drift from `classifyNote`.
- **Conformed to the open population.** These are all figures, each read by a person or by Pax:

  | Reader | File |
  |---|---|
  | Pax/MCP `activeNoteTotals`, and the high-churn-risk `noteRiskFigures` (now the shared predicate) | `server/storage/bookAggregates.ts` |
  | Pax book context: serviced-notes figures and the recent list | `server/storage/paxBookContext.ts` |
  | Dashboard stats (`activeNotes`, `monthlyRevenue`) | `server/storage/workspaceActivityRepo.ts` |
  | VA briefing: open count and monthly; overdue = `summarizeNoteBook(...).lateCount`, no longer "due timestamp passed" | `server/storage/vaBriefingFigures.ts` |
  | Analytics notes value, `getNoteCount` | `server/storage/noteRepo.ts` |
  | Past-maturity alert: now names matured delinquent notes, copy says "open note" | `server/services/portfolioHealth.ts` |
  | Payment calendar, stress test, collection rate, seasoning | `server/services/financeEnhancements.ts` |
  | Forecaster: org-wide forecast, `flagHighRiskNotes`, cash-flow summary, timeline | `server/services/cashFlowForecaster.ts` |
  | P&L notes-receivable block | `server/services/portfolioPnl.ts` |
  | Annual summary `activeNotesCount` and balance | `server/services/bookkeeping.ts` |
  | `/api/finance/projections` | `server/routes-finance.ts` |
  | Avg-note-payment `noteCount` | `server/routes-data-intelligence.ts` |
  | Goals "notes deployed" | `server/routes-dashboard.ts` |

- **The agent's delinquency check** (`core-agents.ts` `checkDelinquencies`) now uses a new `lateOpenNotes`: open notes, each classified, oldest due first. It replaces the active-only `activeNotesPastDue`. A status-only late note reports `daysPastDue: null`.
- Response field names (`activeNotes`, `activeNotesCount`, `activeNoteCount`) are kept, and the comments say they count open notes.
- `getCollectionRate` and `getNoteSeasoning` have no callers. They were conformed for consistency but are not proved by behaviour.

## Kept active-only on purpose (registered in the gate, with reasons)

These are borrower ACTIONS, not figures:
- payment-due notices (`notePaymentDueDetector`, 2);
- reminder work-sets (`paymentRemindersRepo`, 5);
- autopay draws (`achAutopay`, 1).

Also kept: portfolio-summary's `statusBreakdown` "active" slice, which is labelled by stored status next to its own "delinquent" slice.

**Two questions, answered by the founder the same day.** The first push left periodic statements and the servicing wind-down notice active-only, because each changes who receives a borrower-facing message, and asked. Founder ruling 2026-12-20 (#1043 comment 7898071254) answered both YES:
1. Periodic statements DO go to stored-`delinquent` borrowers: "statement duties do not pause when a borrower falls behind". `generateStatementsForCycle` now reads `openNote()`.
2. The servicing wind-down notice DOES reach delinquent borrowers. `runServicingWindDownPass` reads the open book. That same book drives the lender notice and the end-of-wind-down autopay stop, so a lender whose only live notes are delinquent is now also told, and those notes' autopay is also stopped.

Both left the gate's register and joined its CONFORMED list, with the ruling cited. No ruling was asked or given on due notices, reminder work-sets or autopay draws; they stay registered.

Not changed, for the desk to weigh: the lender notice still says AcreOS keeps servicing "your active notes". Editing that text would change the payload under an existing idempotency key, and a lender already notified would have the next day's run refused as a reused key.

## Proof

- `tests/unit/noteFiguresReadOpenNotes.realdb.test.ts`, new. One note of each shape on a real database: active, stored-delinquent and matured, paid off, 3 days past due, and due later today. It drives every conformed reader that has a caller, plus `runPortfolioHealthJob`.
  - With this change: 8/8.
  - Against main's `server/`: 8/8 red.
- `tests/unit/noteFiguresReadOpenNotes.test.ts`, new. An AST sweep of every server file (floor 1,500) for every way to say "stored active only" about a note: `eq`, a one-status `inArray`, a `sql` template, and a JS `===`/`==` on a note-like value.
  - Survivors must match the register's exact per-file counts. Each conformed file must keep adopting the open predicate.
  - It has 8 shape canaries and 7 decoys: a comment, a string, the open list, another status, another table, another entity, and `openNote()`.
  - 31/31. Six product mutations, all red: re-narrowing the P&L, a JS filter in bookkeeping, `openNote` narrowed to `["active"]`, autopay conformed silently (stale register), the Pax SQL filter reverted, and a namespace-qualified `eq(schema.notes.status, "active")`.
- Rewritten to the new truth (dated notes): `paxBookCountsAreWhole` (params now include `delinquent`), `noteRuleEverywhere` (note-risk adopts `openNote()`), `alertingReadsWholeBook.realdb` (`lateOpenNotes`), `portfolioHealth.test.ts` (its mirror and copy), and `freedomNumberHonesty` (the count binds both open statuses; its param walker now reads `inArray`'s nested array). The last one goes red against main's route.
- Neighbour run: every unit test that names a touched module, plus the ratchet set, the realdb suites included. 120 files, 2,079 tests: one failure (`freedomNumberHonesty`, rewritten above, then 11/11). `scripts/ratchet.mjs`: all at baseline. `npm run check`: rc=0.

- Ruling push: `tests/unit/delinquentBorrowerGetsStatement.realdb.test.ts`, new. One borrower, three identical notes (active, delinquent, paid off), on a real database; a statement cycle must cover the first two and not the third. `borrowerServicingWindDown.test.ts` gains a leg asserting the wind-down book's SQL reads `status in (…)` with both `active` and `delinquent` bound, never `status = …`.
  - With the ruling: green. Against the first push's two product files: 5 red (the realdb leg, the wind-down leg, the register sweep and both CONFORMED members).
  - Two product mutations, both red: statements narrowed to a one-status `inArray(notes.status, ["active"])`, and the wind-down book swapped to a list without `active`.

## Next

- Desk: audit, including both inclusions per the ruling.
