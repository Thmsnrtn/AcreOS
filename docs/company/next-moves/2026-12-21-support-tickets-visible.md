## 2026-12-21 — A support ticket Pax files is on Help → Support, and every reply is emailed

### What was wrong
- A customer asked Pax for a person. Pax filed ticket #12 and said it was under Help → Support. That page read a different table (cases) and showed nothing.
- The founder's reply, an approved card's reply and Pax's own answer were written on that ticket and emailed to nobody. Only the autopilot hand emailed, and it pointed to a page that does not exist (Settings → Support).
- A Help case that Pax passed on promised "A human will be on this shortly, typically within minutes". There is no support staff.
- The ticket routes sent the browser AcreOS's internal notes: the diagnostic bundle, the AI confidence score, tool results and codenames.

### What changed
- Help → Support lists the signed-in person's own tickets above their cases: status, the whole conversation, who replied (Pax or AcreOS team), and a reply box. `client/src/components/support-tickets.tsx`.
- The ticket routes return named customer fields only. System notes stay on the server. `server/services/customerComms/supportTicketView.ts`.
- One shared step emails every agent reply once: `emailSupportReplyToCustomer` in `server/services/customerComms/supportReply.ts`. System mail, to the person who opened the ticket, only while they belong to the organization, and never past the suppression list. A failed or skipped email keeps the reply and writes the reason on the reply's row (`actions_performed`).
- Opening a reply box would have let Pax answer tickets it must not. A reply on a ticket already handed on, or on a billing, legal or account-standing ticket, is kept and goes to the support queue; Pax does not answer it. The rule is the existing `supportAutoSendExclusion`. A legal follow-up also opens the founder's legal ask. `server/services/support/customerTicketReply.ts`.
- Writing on a resolved ticket opens it again. If Pax fails to answer, the message is kept and the ticket goes to the queue.
- The case message now says it was passed to the AcreOS team, that no answer time can be given, and that the reply appears there.

### Proof
- 29 new tests: `supportReplyIsEmailed.realdb.test.ts` (20, real routes and PostgreSQL, email stubbed), `supportTicketsVisible.test.tsx` (8), `supportEscalationPromisesNothing.test.ts` (1). Two more in `supportReplyChokepoint.test.ts` hold that every writer of an agent reply emails it.
- 26 mutations, each red, each restored.
- `outboundEmailChokepoint.test.ts` pinned the email inside the autopilot hand; it now pins the shared step, dated.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- Reading or answering a ticket by its number is still allowed for anyone in the same organization, as before. The page lists only your own.
- The founder's reply route for Help cases has no screen, so an escalated case still cannot be answered from the app.
- Resolving a ticket through the founder's escalation "resolve" or `resolve-human` writes a resolution but posts no reply, so the customer sees "Resolved" with no explanation.
- When Pax withdraws an answer it still says "A specialist is reviewing this ticket and will follow up here". The wording is pinned as a decision, so it was left.
