## 2027-01-01 — Mail results say what wasn't measured, and Pax's daily row limit counts batches waiting for a tap

**What was wrong.**

- On the mail Results tab, a template whose mailings carried no code to scan showed a 0.0% response rate, as if nobody had answered. The same figure sat beside its name when picking a template.
- Each month showed "0 calls", and the daily chart drew a flat line for them. Nothing in the app counts calls to a mailing.
- A month with no delivery news showed 0 delivered.
- A month's spend kept the credits that were given back for pieces that failed or were held back for an opt-out.
- The daily limit on rows Pax may add in a batch left out batches still waiting for a tap. Several could each fit the limit and together go far past it.

**What changed.**

- Response rates count only mail that carried a code to scan. Where none did, the screen says "Not measured". A measured mailing nobody scanned is still 0.0%.
- Months say "Not measured" for deliveries and scans when nothing came back to count. Calls are gone from the months, the chart and the downloaded file.
- The daily chart says when a mailing carried no code, and "No scans yet" when it did and nobody has scanned.
- A month's spend leaves out pieces that failed or were held back. Mail that is paid for and still waiting to go out is kept in.
- In the downloaded file, a piece with no code has a blank scan count.
- Pax's row limit adds the rows in batches asked today that still wait for a tap. Declined, finished and expired ones don't count.

**Proof.** `measuredOrNot.realdb.test.ts` runs the real routes and the real counting on a real database, and `mailResultsMeasured.test.tsx` draws the real tab. Nineteen deliberate breaks each fail a test. The tests around it: 1372 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Calls and deals that come from a mailing still aren't counted anywhere.
- A failed piece the mail company may have billed anyway is left out of a month's spend, though its credits aren't given back.
