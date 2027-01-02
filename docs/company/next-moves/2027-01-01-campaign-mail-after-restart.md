## 2027-01-01 — A campaign mailing that is cut off ends with true numbers and a refund

**What was wrong.** A campaign's mailing is charged up front and mailed one piece at a time. If the app restarted part-way, the mailing read "sending" for good. The pieces that never left stayed charged, the ones that did leave were missing from the campaign's count, and nobody was told. A mailing longer than 30 seconds looked like a failure in the browser. The message then pointed at a "mailing history" that did not exist.

**What changed.**
- Every piece is saved before the first one is handed to the mail service, and each one is counted on the campaign as soon as it is accepted.
- A mailing that nobody has worked on for 15 minutes is ended by the job that already sends mail every three minutes. Pieces that never left are refunded to the credits they were paid from, once.
- If the answer for a piece was lost, we look it up in our own record of the send. If that does not say, the piece is not sent again, its cost is not returned, and the campaign says so.
- The team gets one notice with the same words the campaign shows. Sending the campaign again mails only the people who were left.
- A send that was only paused, and wakes up after its mailing was ended, hands over nothing more.
- A mailing that takes longer than 20 seconds is answered as "Your mail is going out".
- The campaign now has a "Mailings" list: how far each one has got, what was mailed, which were tests, and what came back.
- An order's cost now leaves out the pieces that were refunded.
- A campaign email is counted as each one goes out, not at the end of its group of ten.

**Proof.** The tests around it: 7979 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Mailings already stuck before this change are ended the same way once they are a day old. Their teams will be refunded and told, even if the mailing is months old.
- A campaign email group of up to ten that is cut off still keeps the charge (1 cent each) for the ones that never went. Giving that back needs the same piece-by-piece record as mail.
- Mail still goes out from the app that took the request, so a restart still ends a mailing early; it does not carry on by itself. Moving it to the worker would fix that.
