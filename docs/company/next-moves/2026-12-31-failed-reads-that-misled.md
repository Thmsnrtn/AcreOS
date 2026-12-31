## 2026-12-31 — Screens whose failed read led to a wrong next step now say it failed

**What was wrong.** On these screens a read that failed looked like an empty or changed record, and the screen offered an action based on it:

- A deal's checklist said "No checklist applied" and offered a template, which replaces the open items.
- A closed sale offered "Carry this note" even when the check for an existing loan had failed.
- The mail tab said "Connect your business inbox" to people who had connected one.
- The team page offered "Connect Gmail" with the connected inbox missing from the list.
- Notification settings showed loading bars forever, and the weekly digest switch showed off.
- The pipeline said "Bring in your first lead" and dropped every deal figure.
- Sequences said "0 enrolled". The property page dropped the due diligence checklist without a word.
- The redemption clock dropped its counts, "Overdue" included.
- The dispatch list, pending invitations, team channels and direct messages were blank.
- The syndication button stayed gray with no reason given.
- The short error card cut its explanation off after one line.

Five more pages took the server's error message for the record itself:

- A state's regulatory profile and its checklist crashed the page.
- The founder's safety check said "APN is blank" and passed "Property not already closed" for a property it had never read.
- The investor page offered "Create profile" to someone who already has one, and called the directory empty.
- The reseller page showed no tenants and no revenue. The price optimizer left out past results without a word.

**What changed.**

- Each of these says what couldn't load and has a button to try again. The action that depended on it is off until it loads.
- A teammate who may not set up a loan is told the owner or an admin does that, instead of being offered a button the server refuses.
- The short error card shows its whole explanation, everywhere it is used.
- On those five pages a refused read is now an error with a button to try again. The investor buttons are off until the profile is read.
- A new test reads every inline query in the client and fails on one that fetches without looking at whether the server said yes. Two analytics panels are listed as waiting, because pull request 1771 fixes them.
- `failedIsNotEmpty`: 309 reads without an error branch become 287, measured. The deal page goes from 4 to 1, mail from 2 to 1, team chat from 4 to 2.

**Proof.** `failedIsNotEmptyScreens.test.tsx` runs 15 reads through the real screens: the read fails, the retry works, and a good read shows no error. Four more tests cover the teammate without access, the digest switch, the enrolled count and the whole explanation. `failedAnswerIsNotData.test.tsx` runs the five pages; 10 of its 15 tests failed before the fix. 36 deliberate breaks were each caught by a failing test. `carryNoteScreen.test.tsx` now gives its test client the app's own query function, because the loan check uses it. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Once 1771 lands, the two names in `WAITING` (`failedAnswerIsNotData.test.tsx`) can go.
- 287 reads still have no error branch. The ones left on these screens are teammate names, who is online, the optional message summary, and the stage check, which is read again on every stage change.
- Not seen in a real browser.
