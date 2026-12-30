## 2026-12-28 — An uploaded phone photo is shown the right way up

**What was wrong.** A phone stores a portrait photo on its side with a note saying how to turn it. Every image upload passes one check that removes the hidden location and camera details, and that check removed the turn as well. So a portrait photo of a property, a rehab job or a document was stored, and shown, sideways. The field-visit path turns the picture itself, but only after this check, so it had nothing left to read. The same step dropped the photo's color profile, which makes phone photos look dull.

**What changed.**

- The check still removes the location, camera, date, owner and edit history. It now writes back which way up the photo goes, alone, in a segment of its own.
- The color profile and Adobe's color marker stay. Neither says who took the photo or where.
- A damaged or impossible turn is ignored.

**Proof.** `photosStayUpright.test.ts` sends a photo carrying a camera, a place and an owner through the real upload check, for all eight ways a phone can be held, and compares the pixels a viewer draws before and after. 12 deliberate breaks each fail a test. 54 related test files (828 tests) pass. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Photos already stored sideways stay that way: their turn was never kept.
- Hidden details are removed from JPEG photos only, as before. A PNG or WebP keeps whatever it carries, except on field visits.
