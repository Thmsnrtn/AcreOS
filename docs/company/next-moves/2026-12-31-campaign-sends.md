## 2026-12-31 — Campaign sends go to who was picked, at the real price

**What was wrong.** The mail send screen started with every mailable lead ticked, buyers included, and "0 sent" was shown as a success. No built-in mail template could be sent, and a campaign could not be edited. The price on the screen was a list price against every credit the customer had, even when their own mail account would pay. A/B tests could be created and won, though no send ever split. Typed messages lost their line breaks. "Send test email" said it worked when it was refused, and used an invented subject. The campaign panel kept its old state after Activate.

**What changed.**
- Mail starts with nobody picked and uses the picker that email and text sends use. "Everyone on this page" skips buyers. Before and after a send, the screen says how many leads are left out, who and why.
- Mail fills the owner's name, county, state and parcel number from the lead. A lead missing one the letter uses is left out by name. `[Your Name]` blanks and `{{offerAmount}}` are refused before anything is charged. The built-in blind-offer templates no longer name an amount.
- A campaign nobody has received can be edited. The route now takes only the words, the planned date, the budget and draft, active or paused. It used to take the sent count, the spend and the channel too.
- The pre-send check, the estimate and the send ask the same mail lane. Own-account mail needs no credits. House mail counts purchased credits only.
- A/B tests and campaign versions can no longer be created, started or given numbers. One with no recorded sends has no winner. Saved ones can still be read and deleted.
- `shared/outreach/plainTextHtml.ts` turns typed words into safe HTML for campaigns, sequences, buyer blasts, one-to-one email, inbox replies and Pax's email tool. HTML comes out unchanged.
- A typed letter is laid out one way, in a campaign and in a sequence: an inch clear on every side of every page, and two more at the top of the first for the printed address. A sequence's letter used to start in the top left corner, and a long letter ran to the paper's edge at each page break.
- "Send test email" reports a refusal with its reason. It sends the real subject, filled with sample values and marked `[TEST]`.
- A mailing in test mode no longer adds to the campaign's sent count.
- A piece that fails is explained in plain words. The mail service's raw text stays on the piece's record. The pre-send check now needs the same role as the send.

**Proof.** 81 test files, 1,620 tests, passed on the build, four of the files new, and the 205 closest passed again after the last three edits. Twenty-three deliberate breaks were made one at a time: 22 were caught, and one changed nothing because an own-account piece is always 0 credits. The ratchet, organization-scope, reachability and unchecked-mutation lints pass. It was not seen in a browser. The tests around it: 5443 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest. After the audit, `typedLetterLayout.test.ts` lays typed letters out with the real page renderer and measures where the words sit on the PDF. Seven more deliberate breaks were all caught, two of them the faults the audit found. The tests around the audit's fixes: 2684 passed.

**Left open.**
- Every letter in a house mailing is charged the price of the longest one. A letter that would still cost more is held back and its charge returned.
- The A/B engine behind `/api/outreach-ab-tests` has no screen and was not touched. `storage.createAbTest` and `storage.createAbTestVariant` have no caller now.
- One support tip still suggests testing subject lines (`server/ai/supportAgent.ts`).
- A postcard's greeting is "Dear" in Spanish campaigns too.
- Email still leaves a missing county blank, and its `{{state}}` is the owner's mailing state, not the land's.
- Typed letters leave three inches clear at the top for the printed address. That has not been checked against a real proof.
- A campaign can still be edited while it is going out. The mail keeps the first words and the screen shows the new ones.
- The test and live switch reads RangeMeridian's own mail keys, so a customer with only their own key may not be able to switch to live there.
