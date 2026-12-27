## 2026-12-21 — A seller who emails back "stop" is not emailed again

Built on #1676 (every notification switch does what it says), which lands first.

### What was wrong

A seller could answer an email with "please stop emailing me" and nothing recorded it. The reply showed in the inbox, but the next campaign, sequence or typed email could still go to them. A texted "stop" was recorded.

### What changed

- A reply sent to a lead's reply address that asks to stop now puts the address on the list the unsubscribe link writes, through the same function. If they wrote from a different address, that one is listed too, unless it belongs to an AcreOS account.
- Only their own words count. Quoted text, signatures, our own footer, auto-replies and bounces do not. Unclear wording is not counted.
- The lead's timeline says "Unsubscribed from Email", with the date and their words. An unsubscribe click now shows there too; before, it showed nothing.
- Texting consent, do-not-contact, calls and letters are not touched.
- Two send paths never read the list and now do: Pax sending through a connected Gmail, and a person's own connected Gmail or Outlook.
- If the request cannot be saved, the webhook fails and the retry is processed. Before, the retry was dropped as a duplicate.

### Proof

- `tests/unit/emailStopRequest.test.ts` covers wording. `tests/unit/emailedStopIsRecorded.realdb.test.ts` runs the real inbound handler, then the real send paths, on a real database. 88 and 10 cases, all passing. Neighbouring tests pass too.
- Each fix was broken on purpose and its test failed.
- `npm run check`: rc 0

### Left open

- Mail that carries no lead reply address (workflow email, buyer blasts, deal rooms, some Pax email) and replies to a person's own Gmail or Outlook never reach this code. A stop there is still lost, and so is one sent to the `unsubscribe@` address in our email headers.
- "Stop mailing me letters", "stop calling" or "stop texting" said by email is not recorded for any channel. "Wrong person" and requests not in English are not counted.
- The list covers every organization, so a stop to one stops email from all, as an unsubscribe click already did. There is no way back for the operator. Both are founder decisions.
- The lead page has the timeline line only, no badge.
