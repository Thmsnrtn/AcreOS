## 2026-12-31 — A STOP to the old number counts after Twilio is disconnected and connected again

**What was wrong.** When a customer changed the number their texts leave from, the old number was kept, so replies and STOPs to it still arrived. That worked while Twilio stayed connected. A customer who disconnected Twilio first and then connected the same account with a new number lost the old one: a STOP sent to it was refused, and the app would text that person again from the new number.

Buying a number had a gap of its own. If the connection dropped after Twilio was asked, the customer saw a general error. Twilio may have sold the number by then, so trying again could put a second one on their bill.

**What changed.**

- Connecting Twilio compares the new number with the last one connected, even if it was disconnected in between. If it is the same Twilio account with a different number, the old number is kept on the customer's list and texts to it still arrive.
- Only the account and the number of a disconnected login are read. The login itself is never used again.
- When a purchase ends without a clear answer, the customer is told the number may have been bought and to check Twilio first. This now covers a dropped connection, an answer cut short, and a number we couldn't add to the list.

**Proof.** `oldNumberStillTakesReplies.realdb.test.ts` disconnects and reconnects through both forms on a real database, then sends a signed STOP to the old number. `orgPhoneNumbers.test.ts` covers the three ways a purchase can end without an answer. Seven deliberate breaks each fail a test. The tests around it: 1588 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- While Twilio is disconnected, texts to the number are refused, because there is no login to check them with.
- After a different Twilio account is connected, texts to the old account's number are still refused.
- Not tried against a real Twilio account.
