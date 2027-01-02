## 2027-01-02 — A buyer blast that gets cut off finishes, and nobody gets it twice

**What was wrong.** A buyer blast sent every email from inside one request, all at the same time, and wrote down the result at the very end. If the server restarted half-way, the blast stayed at "queued, 0 sent" for good, though some buyers had it. Pressing Send again emailed those same buyers a second time.

**What changed.**
- Each buyer's email carries its own once-only key, so a second attempt can't send it twice. The same blast pressed twice is one blast, and a new one about the same property waits until the first has gone out.
- A small job looks every five minutes for blasts that stopped moving, and emails only the buyers who weren't reached. It asks again who wants email, whether the property can still be offered, and whether the account is paused or far behind. A state warning counts as accepted only if it was accepted for that blast.
- After a day what is left is closed, and each buyer shows why they weren't emailed.
- An email whose answer was lost reads "may have been sent". It isn't sent again, and it counts toward the limit of two blasts a week.
- Emails go out five at a time, where up to 500 used to leave together.
- A long list answers after 20 seconds with how far it got. The page says the blast is going out and counts up by itself. If no answer comes back, it says to check the list first.

**Proof.** Real routes, database and once-only record, with only the call to the mail provider replaced. 13 tests leave a blast the way a restart does and finish it, and 7 cover the page. Two presses at the same instant are held until both are waiting, then let go. 24 deliberate breaks each fail a test. The tests around it: 1642 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Not tried against a live mail provider.
- "May have been sent" stays that way: nothing asks the provider later.
- An email the provider refused isn't tried again.
- The old code kept no record of who it had emailed. One it left half-sent less than a day before this goes live would be sent again in full, so look for such a blast before switching production over. Older ones are closed as not sent, though some buyers may have been emailed.
