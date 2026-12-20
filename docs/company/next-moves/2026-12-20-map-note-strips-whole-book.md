## 2026-12-20 — Map note strips read the whole book (DEFECT-0171 client residue)

Cloud lane. Branch `claude/map-note-strips-whole-book-*`, draft PR.

## What changed

- The Map door's three note strips (`client/src/components/maps/PersonaMapStrip.tsx`) no longer fetch the capped `/api/notes` list and sum it in the browser. They render `GET /api/notes/book-summary`, the whole-book figures the Today widgets already use, through a shared hook, `client/src/hooks/use-note-book-figures.ts`. The Today widgets (`type-specific-widgets.tsx`) now import the same hook instead of a local copy.
- `/api/notes/book-summary` gains `mostLate` (`mostLateNote` in `shared/notes/noteBookReports.ts`): the oldest-due late note across the whole book, with its borrower and days past due. Days are always positive, or null when the note is late by stored status only.
- Servicer strip: it names the server's most delinquent note. A status-only late note reads "marked delinquent". Notes with no due date read "N no due date" instead of "All current".
- All three strips: an outage shows an error state, not the empty state, and a sample-only workspace's empty state says the sample notes were left out (founder ruling items 5 and 6).

## Proof

- `tests/unit/mapNoteStripsRenderTheWholeBook.test.tsx` (new, jsdom, the real strip for each persona): 18 tests. Against main's strip, 15 are red.
- `tests/unit/noteWidgetsReadTheWholeBook.realdb.test.ts`: four new cases on a real database with 5,003 notes. The realdb suite is 15/15, none skipped.
- Mutations: 11 product mutations (S1–S11), all red.

## State of DEFECT-0171

It stays OPEN. On the client, the capped list is now read only by pickers, the Finance ledger table and "has any notes" presence checks, none of which computes a total. The registry entry records the server items that are still to verify.

## Next

- After this lands, the desk can re-walk the DEFECT-0171 bullet list against main and decide whether it closes.
