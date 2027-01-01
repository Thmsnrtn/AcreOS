## 2026-12-31 — A message's own time zone counts, and files dropped together all arrive

**What was wrong.** Small faults left by the message-history import, and four more like them.
- A time that named its zone only in brackets, "2025-03-14 16:05 (UTC)", lost the bracket and was read on the company's clock, hours off. A zone we can't place, "(Pacific Time)", was dropped as quietly.
- After an upload, people who had said STOP but had no phone number were named up to fifty, with no word that there were more. A number too short to be one, "555", was counted as marked do not contact, and nobody was.
- Dropping several PDFs on a Documents panel uploaded the first and said nothing about the rest.
- A rehab photo upload that stopped partway left the photos it had saved off the screen until a reload.
- A parcel's history said "Held 0 yrs" when no sale or change of owner had been seen, because the clock started at our own first look. Two value readings days apart were multiplied up to a yearly change.

**What changed.**
- The zone in brackets is used when the time has no other. One we can't place refuses the row with a reason, like an unclear zone written outside brackets.
- The upload result names the first fifty and counts the rest. A STOP is counted as marked only when the lead really is marked, so a number that can't work is listed with the missing ones.
- Every dropped or picked PDF is sent, one after another. One refused doesn't stop the others, and the message names what was saved and what wasn't, with the reason.
- The photo gallery reloads after a failed upload too.
- The history says "Held at least 3 yrs" when the start is only our first look, and nothing when that is under a year. A yearly change needs readings at least six months apart.

**Proof.** 21 deliberate breaks of the changed code were each caught by a test, four of them only after a test was added or corrected. The tests around it: 1422 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- "(Pacific Time)" with no offset is refused rather than worked out for the date, because the export doesn't say if summer time applied.
- Rehab photos still can't be removed or given another tag, and the date under one is when it was uploaded.
- Several documents picked together share one category.
