## 2026-12-30 — Email setup says what really connects email

**What was wrong.** Email to a customer's sellers, buyers and borrowers goes out only from the customer's own Amazon SES account, added under Settings → Pax & connections → Open your keys. The app said other things:
- When a first email was refused, the message sent people to "Settings → Connections", which does not exist, or told them to verify a sending domain, which no screen can do.
- Settings had an Email Settings section with a "Platform Email" switch, custom domains and reply routing. It saved rows marked verified that nothing sending email ever reads.
- The Inbox asked whether RangeMeridian's own accounts were working, not the customer's. The answer was also sent before it was ready, so the page said "not configured" even to customers who could send.
- A new campaign's type list could grey out Email or Text on the health of RangeMeridian's accounts.
- Email Domains saved a domain as Pending when no SendGrid account was connected. Only SendGrid can check it, so it stayed Pending forever.

**What changed.**
- One sentence says how to connect email (`server/services/connectEmailWords.ts`), and every refusal uses it: sends, campaigns, buyer blasts, workflows, borrower notices, statements, price previews and Pax's facts.
- The Email Settings section, its six routes and seven storage methods are gone. The table and anything saved in it stay.
- `GET /api/integrations/status` answers for the customer's own accounts, with the same two checks the senders use. The Inbox shows it per channel and links to the keys page.
- A campaign can be written before its account is connected, and the form says what to connect to send it.
- A domain is saved only once SendGrid has taken it. With no SendGrid account, or a refusal, nothing is saved and the message says why.
- The keys page, the setup checklist and Pax's connected list name Amazon SES for email instead of SendGrid.

**Proof.** Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest. New tests cover the real routes, vault and database, the Inbox and the campaign form, and read every source file for the two wrong directions. Eleven deliberate breaks each fail a test.

**Left open.**
- Own keys need Pro or Scale, so a customer on Free or Starter cannot email their sellers and buyers.
- The public landing page still names SendGrid. Public claims are held for the founder.
- `server/services/orgEmailIdentity.ts` can send from a customer's verified domain without their own SES account, but no screen reaches it.
- Nothing checks that the address a customer types is one Amazon has verified until the first send.
- The `email_sender_identities` table stays, with nothing reading or writing it. Dropping it is a founder decision, so it is recorded in `scripts/ratchets/reachability.json`.
