## 2026-12-28 — An email to our unsubscribe address opts the person out

**What was wrong.**

- Every email we send offers two ways to unsubscribe in its headers: a link, and an address to write to. A mail program can use either for its Unsubscribe button. The link worked. The address was `unsubscribe@` our main domain, and nothing in the app reads mail sent there, so the person kept getting email.
- When the database could not be read, the unsubscribe page said the link was invalid.

**What changed.**

- The address in the header is now on the domain whose mail reaches the app, and the subject carries the same per-person code as the link.
- An email to it opts out the address the original was sent to, the same way the link does: on the suppression list, and on the timeline of each of the organization's leads at that address.
- The code decides who stops, not the sender line, which anybody can write. Without a code we issued nobody is opted out.
- A request that cannot be written fails, so it is delivered again. The unsubscribe page now also fails instead of calling a good link invalid.
- `honourUnsubscribeToken` is the one place all three ways go through.

**Proof.**

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

`emailedStopIsRecorded.realdb.test.ts` sends an email through the real sender, reads the address and subject from its header the way a mail program does, and posts the answer through the real signed webhook to a real database. Seven deliberate breaks each fail it.

**Left open.**

- It needs the receiving domain to accept mail for `unsubscribe@`. If the mail provider's rule names only the `inbox+` addresses, that rule must be widened. That could not be checked from here.
- If `UNSUBSCRIBE_MAILTO` is set on a server, it still wins, and mail sent there does not reach the app.
- Emails sent before this keep the old address in their headers.
- Mail sent from an organization's own Gmail or Outlook goes back to that mailbox. A request to stop in it is still seen only by whoever reads it.
