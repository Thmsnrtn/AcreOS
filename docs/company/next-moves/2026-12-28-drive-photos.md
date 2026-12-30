## 2026-12-28 — Photos taken in Drive Mode are on the lead, and an upload over a limit says what the limit is

**What was wrong.**

- Drive Mode said a photo was "Saved to the lead", and no page showed it. The photo was stored; nothing read it back.
- It also sent where the photo was taken in two fields the server does not read, so the place was dropped.
- If the same picture was already on another lead, the upload answered with that lead's record. The lead it was sent to got nothing, under the same "Saved to the lead".
- The two photo uploads are written for up to 10 photos, but the shared upload code stopped every request at 5. The sixth photo, or one photo over 10 MB, was answered as a fault on our side.
- On the privacy page, the box that asks you to type DELETE MY DATA lost the cursor after every letter, so it could only be filled in one click per letter.

**What changed.**

- A lead's page has a Photos card, on the phone and on the desktop, fed by a new `GET /api/leads/:id/photos`. Links are signed for a short time and only for files in the organization's own storage. It follows the same rule as the rest of the lead for people who only see leads assigned to them.
- Drive Mode sends the place in the field the server reads, and refreshes the card.
- A picture already on another lead gets a record of its own on this one, over the file already stored.
- `createUploadMiddleware` takes `maxFiles` (5 unless said; 10 for the two photo routes). Over a limit is now a 400 or 413 that names the limit, for every upload in the app. A refused file type is a 400 as well.
- The privacy page's frame is built once per page instead of once per letter.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** `uploadLimitsAreSaid.test.ts` sends 10 and 11 photos, and one too big, through the real routes and the real error handler. `leadPhotosAreShown.test.tsx` saves a lead and a photo in Drive Mode and reads the card. The code was broken on purpose 18 ways; 17 failed a test, and the other changes nothing, because a second check refuses the same rows. The 455 test files that touch the changed code were run and their failures fixed. One of those was a real find: the photo route loaded the whole lead, contact details included, only to see that it exists. It now reads the id alone. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The card shows the stored full-size picture, not a small copy. No small copies are stored.
- A photo can be added to a lead only from Drive Mode, and can't be removed.
