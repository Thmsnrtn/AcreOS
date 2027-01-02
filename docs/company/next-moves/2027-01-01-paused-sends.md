## 2027-01-01 — A read-only account's outreach waits, and can always be stopped

**What was wrong.** When a customer paused their subscription, or their payment was more than a week late, the app told them the account was read-only. In the background it carried on: sequences, workflows, scheduled tasks and queued mail still went out in their name. They also could not turn any of it off, or export their records, because those buttons were refused too. Separately, some of our own emails were noted as sent when they had been refused, so nobody tried again. That included the notice before a yearly plan renews. And lead scoring only looked at a hundred accounts.

**What changed.**
- While an account is read-only, its sequence steps, workflows, scheduled tasks, queued mailings and queued offer letters wait. Nothing is sent, used up or marked failed.
- When the account is back, each waiting item goes out. A lead gets only the one step that was due. The next step is spaced from that day, so several days of messages never arrive together. Replies, opt-outs and quiet hours are checked again first.
- Trials, the first week of a late payment, and accounts back on the Free plan keep sending as before.
- Loan servicing does not wait. Statements, receipts, autopay and wind-down notices go out as before. So do a customer's own workflows about payments, notes, rent, repairs, leases and stays.
- A customer can always stop: turn off a sequence or workflow, pause or cancel an enrollment, pause a campaign or scheduled task, cancel a waiting mailing, take back a queued offer letter, mark a lead do not contact, or pause Pax. Starting, resuming and editing are still refused.
- Each active sequence has a "Turn off" button on its card. Before, it could only be turned off inside the editor.
- "Export everything" works while the account is read-only.
- The yearly renewal notice, the trial notices and our own follow-up emails are noted as sent only when they were. A refused one is tried again: the renewal notice the next day, trial notices within the hour during the day, the others at the next run. The wording of the renewal notice is the same.
- The "come back" email said "days since you last logged in". The number was days since the last activity in the account, and it now says so.
- Lead scoring and campaign suggestions go through every account that may act.
- A test lists every file that can send an email, text or letter, and what it does while an account is read-only. A new one fails the test until someone decides.

**Proof.** The holds, the stops and the export are tested through the real code and routes on a real database, for each kind of account that may send and each kind that may not. Each rule was broken on purpose and a test failed. The tests around it: 3852 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- After a long pause (up to 90 days) waiting work still simply carries on. It may be better to ask the customer first.
- If the email provider never says whether a renewal notice went out, it is not sent again by itself, so that nobody gets it twice. It is reported as failed each day.
- Disclosures with a legal date keep going out while an account is read-only.
- Going through every account means more AI use by campaign suggestions as accounts grow. The existing spending limits and the off switch still apply.
