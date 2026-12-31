## 2026-12-31 — Refund requests can be decided on the Decisions page

**What was wrong.**

- Refunds that need the founder waited in a queue that no screen showed. The approve and deny routes worked, but nothing in the app called them, and the alerts told the founder to send a POST request.

**What changed.**

- The Decisions page has a "Refund requests" section, hidden when nothing waits. Each request says how much, for whom, why it is owed or was asked for, why it waits, since when and whether it is overdue, and names the Stripe charge.
- The server writes the sentences and picks the buttons from what is recorded (`server/services/refunds/refundWords.ts`). A request that approving can't send says so, says what to do in Stripe, and offers only "Close request".
- Approve asks first and names the amount. Deny needs a reason and says whether the customer is emailed it. A refund nobody asked for is denied without an email, and the screen says that too.
- When we don't know whether a refund went out, the two buttons are what Stripe shows: refunded, or not.
- The alerts and questions about refunds send the founder to this section, in plain words. Internal codes are gone from the text and kept in the alert's data. The server's refusals are in plain words too.
- What approve, deny and "check in Stripe" do, the $500 limit and every refund rule are as they were.
- Two lists on the Decisions page now load through the shared loader, which has a time limit and refreshes an expired sign-in. Two checks that could never run are gone. That makes room in the founder download, which was about 100 bytes from its limit with every open change together.

**Proof.**

`refundRequestsDesk.realdb.test.ts` makes each kind of request on a real database and calls the real routes with a fake Stripe: approving is offered exactly when it works, and the email and the end of the plan are what the text promised. `refundRequestsSection.test.tsx` renders each kind and presses the buttons. Twenty-eight deliberate breaks each fail a test.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- No screen lists the system alerts themselves, so an alert that says a refund went out but the email or the plan change failed is only seen in the briefing's count. The new section shows such a failure once, right after the button is pressed.
- Typing an answer to a refund question does not decide the refund, and deciding the refund does not close the question. The question now says the first part.
- Denying a request emails nobody when the account has no owner email on file, and nothing reports it.
- The founder bundle is almost full: 2,154.7 KB of 2,155.
