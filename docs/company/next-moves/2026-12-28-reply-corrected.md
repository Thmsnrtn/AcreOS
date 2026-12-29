## 2026-12-28 — A buyer's reply logged by mistake can be put right

**What was wrong.**
On a buyer blast, tapping "Interested" or "Not" made both buttons disappear. A tap on the wrong buyer could not be undone, and the blast kept counting that reply. Correcting one through Pax or the API counted the same buyer twice, because each save added one to the total.

**What changed.**
- After a reply is logged, the page offers the other answer and "No reply", which takes it back.
- The blast's reply count is counted from its buyers each time, so a corrected reply is still one reply. Old totals put themselves right the next time a reply on that blast is saved.
- The save no longer accepts delivery states such as "bounced". Those are for the mail system to report.
- A failed save shows the reason once.
- Tests were added for four things earlier changes left unchecked: the statement email that is really sent carries the lender's saved name; the signing page is told who sent the document; an edit made while a tax list uploads is kept; and a parcel listed twice in one file is filled from its first line.

**Proof.**
15 deliberate breaks each fail a test, the new ones on a real database through the real routes. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Pax can log or switch a reply, but not take one back.
