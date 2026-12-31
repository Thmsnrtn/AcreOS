## 2026-12-31 — A listing can be changed and put back on the market, and a scheduled prompt keeps its own time

**What was wrong.**

- No screen could change a listing. A wrong price meant deleting it and typing it again.
- "Unpublish" said the listing could be published again later. Nothing let a withdrawn listing back.
- Some states have a rule to read before a contract is advertised. The server asked for a yes, and the listing screens had no way to give one.
- The text for Craigslist never carried a phone number or email. It read two fields that don't exist.
- A prompt set for "every day at 8 AM" ran at 8 AM once, then at 8 AM New York time. Resuming a paused prompt ran it at once.
- Each listing showed "0 views" and "0 inquiries". Nothing counts either.
- The files on a deal, a property or a bought note did not follow the same who-can-see rule as its other documents.

**What changed.**

- A listing has an Edit button until it is sold. Its form is the one used to create it. If an ad is already out, the screen says that ad keeps the old details.
- A withdrawn listing has "Put back on the market". The server first checks that the land can still be offered and that the state allows it.
- The listing screens show the state's rule, its source and whether an attorney has reviewed it. Going ahead is recorded, as before. A state that blocks it is still refused.
- The Craigslist text uses the phone and email saved for the company. With neither saved, the customer is told, and the buyer's text stays silent about it.
- A scheduled prompt keeps the time zone saved with it, and the form says which one that is. Resuming waits for the next set time. If a prompt couldn't be saved, the form now says so.
- The view and inquiry counts are gone, with the promises to keep them. The lowest price the seller would take shows in the detail view.
- A cash-only listing no longer saves a loan rate and term nobody chose.
- A listing's prices have to be numbers above zero, on a new one and on a change.
- Publishing again too soon, or over an ad not yet said to be down, says so and what to do. It said "Duplicate suppressed".
- A time zone that doesn't exist is refused in words instead of failing.
- Files on a record follow the same who-can-see rule as its other documents.

**Proof.** `listingsCanBeChanged.test.tsx` drives the real page and the rule question. `listingMarkListed.test.ts`, `offerCompliance.realdb.test.ts`, `scheduledPromptTimes.test.ts` and `recordFilesFollowTheirRecord.realdb.test.ts` run the real routes. 22 deliberate breaks, all caught. The audit of the first version found nothing blocking; its small points on listings and time zones are fixed here. The tests around it pass with main merged in. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Changing a listing doesn't change an ad already posted somewhere else.
- A prompt scheduled before this keeps its next wrong time once, then uses its own zone.
- An organization's own time zone still starts as New York, and no screen can change it.
- Not tried in a real browser.
