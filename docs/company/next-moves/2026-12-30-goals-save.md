## 2026-12-30 — Goals save from both screens and count only their own dates

**What was wrong.** The Goals page asked for a category, a unit and a deadline that nothing stores, so every goal set there was refused. The form in Settings did save, but its goals counted everything the organization had ever done: "10 deals this quarter" opened as finished for anyone with 10 deals ever. "Leads contacted" read a record nothing writes, so it was always 0. "Revenue" was note payments without saying so. A target of 0 was accepted.

**What changed.**
- Both screens use one form and one list, so they ask for and show the same thing.
- Progress counts from the goal's first day to its last, in the organization's time zone. Sample data is left out.
- Each type says what it counts. Deals closed: every closed deal, bought, sold or assigned, on its closing date (or the day it was last changed when it has none). Notes deployed: notes that start in the dates, even if paid off since. Note payments received: what borrowers paid on notes the customer made. Leads contacted: each lead once, from calls, texts, emails and contacts marked by hand; mailed letters and postcards are not counted.
- A target of 0, or an end date before the start date, is refused in plain words, by the form and by the server.
- Deleting asks first, and deleting a goal that isn't yours says it wasn't found.
- A goal shows "Ended" or "Not started", and no longer rounds 99.9% up to complete.

**Proof.** `tests/unit/goalsSaveAndCount.realdb.test.tsx` fills in both real forms, sends what they send to the real route and database, and reads the answer back on both screens. 22 deliberate breaks, 22 caught. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A goal can't be edited, only deleted and set again; there has never been an edit route.
- Any member except a viewer can set or delete goals. That is the rule already in place.
- Payments on notes the customer bought, and mailed letters, count toward no goal type.
