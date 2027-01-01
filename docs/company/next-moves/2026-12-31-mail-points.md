## 2026-12-31 — A state written out in full counts, and a template asks before it replaces your message

**What was wrong.** Two small points left from the mail composer work.

- A property address ending in "Smithville, Texas" was not read as a state. The owner's own state stood in for the land's, so the lead was left out of a Texas mailing and could be picked for one in the state where the owner lives.
- Picking a template replaced whatever was already typed in the message box, without asking.

**What changed.**

- `shared/leads/parcelState.ts` reads a state spelled out at the end of the property address. Two letters at the end, then the list's own "Property State" line, still come first.
- Many counties and towns are named after a state, so "CR 210, Delaware" is not read. There must be a ZIP code, or a town right before the state. A lot, a road or a section number is not a town, so "Lot 7, CR 210, Texas" is left alone.
- The mail audience looks for the full name too, not only the two letters.
- "Use" on a template asks "Replace your message?" when the box holds words the customer typed. An empty box, or another template's untouched text, is filled without a question.

**Proof.** 21 of 21 deliberate breaks were caught. The tests around it: 1305 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- "12 Oak St Dallas, Texas", with no comma before the town and no ZIP code, is still not read, because it looks the same as a road in a county named Texas.
- A town whose name ends like a road ("Orchard Place, Texas") is not read without a ZIP code.
