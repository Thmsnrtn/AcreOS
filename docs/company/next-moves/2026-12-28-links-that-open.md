## 2026-12-28 — Links in our emails open a page that exists

**What was wrong.**

A test checks that every link the server sends opens a real page. It read bare paths in named fields, such as `actionUrl: "/deals"`. It never read a full link, such as `${appUrl}/deals`, which is how every email writes one. So these were broken while it passed:

- The on-call alert email's button and its text link. The person woken by it got "page not found".
- The founder's weekly digest: both of its buttons, both links at the foot and the text link.
- The weekly spend report: every link.
- "Manage preferences" in the customer's daily briefing email.
- The text a seller pastes into a Craigslist ad: "View more photos and details" pointed at a page the public cannot open.

Also found while checking alerts:

- Marking a deal accepted sent the person who had just marked it a phone alert saying so, even with "Pause all" on or in their quiet hours.
- `GET /api/enhancements/payment-calendar` called every past due day "late", paid or not. No screen uses it.
- The "Note Payment Received" automation also ran on every rent payment. A landlord who holds notes too got a run about "Note #" with no borrower.

**What changed.**

- The test reads full links too. An id in a link matches only a page that takes one.
- The founder links open The Letter, Decisions, or the optimizer tab of the costs page. The preferences links open the notifications tab in Settings.
- A listing carries a web link only when it has one, so the Craigslist text leaves the line out.
- The accepted-deal phone alert is gone, with four sibling functions nothing called. The payment calendar is gone.
- That automation runs on loan payments only, including where it was turned on before today. A customer's own rule on "Payment received" still hears both.
- Three links to pages that were never built are listed in the test as a list that may only shrink. It also fails if a screen starts offering one: sharing a deal with an attorney, a deal-room invitation, and our own ad catalog.

**Proof.**

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

All 8 deliberate breaks are caught.

**Left open.**

- Those three pages are not built.
- A link assembled from several variables, or by adding strings, is still not read.
- An opened link can still land on a page the reader has no right to see. The test does not check that.
