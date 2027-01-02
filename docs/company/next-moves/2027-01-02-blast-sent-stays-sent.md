## 2027-01-02 — A buyer who got the blast reads as sent, and the preview says who is left out

**What was wrong.** Two senders can be at work on one buyer blast: the request that made it, and the job that finishes a blast which stopped moving. Nobody was emailed twice, but when a slow first sender woke up, a buyer who did get the email could read "not sent", with a technical message. That buyer didn't count toward the limit of two blasts a week, so they could be emailed again sooner than they should. Separately, the preview left out matched buyers who have no email address, or who aren't marked as cash buyers, without saying so.

**What changed.**
- An email that went out now replaces "not sent" and "may have been sent". If a blast was closed while an email was on its way and its answer was then lost, that buyer reads "may have been sent". A bounce or a reply stays.
- A sender that is turned away because the other one has the email looks up what the other one got for an answer, and writes that down: sent, or the provider's own reason.
- The preview names matched buyers with no email address, and says how many aren't marked as cash buyers and how to include them. A person with two records who is being sent to isn't counted.

**Proof.** Real routes, database and once-only record, with only the call to the mail provider replaced. Each way a sent email could read "not sent" is forced by holding one sender while the other works. 14 deliberate breaks were each caught. The tests around it: The tests around it: 1308 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Not tried with a live mail provider.
- A blast closed in the same moment its sender has picked the next few buyers can still email those few. They now read as sent.
