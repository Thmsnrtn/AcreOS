## 2026-12-21 — Due diligence says "passed" only for something that was actually checked

Fixes findings 1, 3 and 4 of the daily land-investor hunt. Each was re-verified at both ends before it was changed.

## What was wrong

**1. The due-diligence checklist passed things nobody had checked.**
- A parcel with no coordinates, or a wetlands service that was down, came back as "no wetlands", and the checklist wrote "passed".
- No treasurer source for back taxes was written as "passed: no back taxes". An unknown tax-sale status was written as "failed".
- The EPA lookup read a field the lookup never returns, so the EPA Superfund item passed for every parcel, with contaminated sites next door or not.
- "Run all" started five lookups at once and each saved its own copy of the whole list. The last one to finish erased the others.
- "Auto-annotate", Pax's environmental answer, two PDF reports and the enrichment card had the same fault: silence read as "low risk", "0 sites" or "likely clears".

**3. The property's "Quick Verdict" was a count of filled-in fields.**
- Three filled fields read "Strong Buy"; one read "Pass". No price was compared with anything.
- Pursue, Pass and the research notes were sent to an address that does not exist, so every one of them failed.
- The parcel page's "0/5" due-diligence card read fields nothing writes. It stayed 0/5 with a finished checklist.

**4. Parcels could not be entered or corrected.**
- The form refused real parcel numbers such as `R-12.034/A`, and `N/A`.
- New parcels were saved as "available", a status the closing step did not recognise, so a bought parcel never became owned.
- There was no way to edit a parcel.

## What changed

**1. One rule, in `shared/diligence/checklistLookups.ts`, used by the writer and by every reader.**
- A pass or fail is written only from an actual answer. Otherwise the item stays open and says "Not checked: …" with the reason.
- An unanswered lookup never overwrites a decision a person already made.
- "Run all" makes one save holding every result.
- Auto-annotate, Pax's environmental answers, both PDF reports, the enrichment card, the tax land-exit reading and the saved percent complete follow it. The PDFs name what they did not check. The PDFs do not contain the checklist itself.

**3. The card reads "Facts on file: n of 4", "Not a recommendation", and names each fact.**
- Pursue and Pass save through the existing PUT route and send only their own fields. They are hidden once a parcel is under contract, owned, listed or sold.
- Research notes save the same way, and unsaved text is saved when the panel closes.
- Saving no longer re-runs the paid comps lookup (10¢ each time).
- The parcel page card counts the real checklist, and says "Couldn't load" when it cannot. Its Due diligence tab now shows the real checklist.

**4. Parcels take the numbers counties use, and can be edited.**
- A parcel number is accepted as the county prints it (letters, dots, slashes, dashes) as long as it holds a digit, or it can be `N/A`.
- New parcels start as "prospect". When a purchase closes, existing "available" and "closing" parcels become owned too.
- An Edit button (property dialog, parcel page, phone) covers the parcel's details, purchase price and date, list price, sold price and sold date.
- The form sends only the fields that changed. The PUT leaves any field it is not sent alone. The one exception was the due-diligence data block, which it replaced whole; it now merges it.

**Chosen defaults. The founder can change any of them.**
- A lookup that could not answer leaves the item open.
- Saved passes that came from an unanswered lookup are not rewritten. They are shown as "Not verified" and do not count as done.
- An empty EPA answer leaves the Superfund item open. The source is EPA's Toxics Release Inventory, which is not the Superfund list, so it can raise a warning but cannot clear the item. The hunt report had suggested passing it.
- "Pass" on a parcel saves the status "prospect", with the decision recorded beside it. The property vocabulary has no "rejected" status. "Pursue" saves "due_diligence". An offer already sent keeps its status. Either choice can be changed.
- The card's wording: "Facts on file", with no advice.

**What the saved data cannot tell us**
- A flood pass saved before 2026-09-29 from an empty FEMA answer was stored as Zone X. It looks exactly like a real one and still shows as passed.
- A status a person set by hand on top of an old lookup looks the same as one the lookup wrote. If the lookup data shows no answer, it reads "Not verified" until they set the status again.
- A back-taxes pass with no lookup data and a note in the customer's own words is trusted as theirs.

## Proof

**New tests: 58 in 7 files, all passing. They run the real code.**

| File in `tests/unit/` | Tests | What it covers |
|---|---|---|
| `diligenceLookupsNeverPassUnanswered.test.ts` | 16 | The rule, the lookups, the lookup routes |
| `dueDiligencePanelSaysWhatItChecked.test.tsx` | 5 | The checklist on screen, "Run all" |
| `paxEnvironmentalAnswerNamesWhatWasNotChecked.test.ts` | 5 | Pax's answer |
| `ddReportSaysWhatWasNotChecked.test.ts` | 4 | The reports |
| `propertyPageSavesWhatItSays.test.tsx` | 16 | Facts card, Pursue and Pass, notes, edit and add forms |
| `propertyEditAndCloseAreReal.realdb.test.ts` | 9 | The PUT and the close, on a real database |
| `parcelPageCountsTheRealChecklist.test.tsx` | 3 | The parcel page card |

**Mutations: 30, all red.** Each puts one old behaviour back, and at least one test fails. They cover:
- each lookup's silence, the EPA field, saved false passes, and "Run all" saving five times;
- Auto-annotate, Pax and the reports;
- the verdict wording, the wrong save address, and "Pass" writing "rejected";
- notes lost on close, and paid comps re-run by each of the three saves;
- the parcel page's dead fields, the old parcel-number rule, "available", and the edit form sending every field;
- the due-diligence block being replaced, and the percent counting silence.

The first round caught two mistakes of ours:
- We had believed the save route refused dates. It never did. The extra code for that is removed.
- Two of the paid-comps saves had no test. They do now.

**Rewritten test:** two EPA cases in `server/services/checklistAnnotation.test.ts` fed the field the lookup never returns, so they pinned the fault. They now use the real shape, with a dated comment.

**Neighbour tests:** 192 files, 2,979 passed, 30 skipped. Two whole-repo scans hit their 30-second limit on a busy machine: `onConflictTargetsAreFullUniqueConstraints` and `propertiesAndDealsAreDeletedByStatus`. The first passed on a re-run. The second timed out again, then passed 14 of 14 with a longer limit.

**Ratchet:** `as any` is lowered from 880 to 879.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- The research panel's "completeness" still reads three fields nothing writes.
- Other actions in the property dialog (enrich, fetch parcel, delete, change status) still re-run the paid comps lookup while the dialog is open.
- The map strip and the per-type widgets do not count older "available" parcels as pre-purchase.
- One Pax skill (the strengths-and-weaknesses summary) still says "Strong buy", and marks environmental as analysed when its lookups failed.
- The checklist's own "completed" status is not taken back if its percent later drops.
- Neither PDF report has a button in the app.
- Findings 2, 5 and 6 of the same hunt are not in this change.
