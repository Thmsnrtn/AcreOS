## 2027-01-01 — The daily email can be turned off, and the monthly letter arrives

**What was wrong.**

- The morning email told a customer to call people who had asked them to stop. It also counted sample data, and deals that had been deleted.
- It had no off switch. "Manage preferences" led to a page without one, and its unsubscribe link stopped every email we send that person, payment notices included.
- A worker restarted between 13:00 and 14:00 UTC sent it twice, and one that was down for that hour skipped the day.
- The monthly letter has never reached anyone. Its save needs one row per account per month, no unique index said so, and the database refused every letter.
- If it had been sent, it would have carried the month it was written in rather than the month it is about, linked to a page that is gone, and could tell a customer their account "has a few early warning signals" from our own guess at who may leave.

**What changed.**

- The daily email leaves out anyone who said stop, sample data, deleted deals and leads with no score. Dates are the account's own. A lead's line no longer starts with an empty county.
- Settings, Notifications has two new switches: "Your daily email" and "Your monthly letter from Pax". Both start on. "Turn off this email" in either one turns off that switch and nothing else, and works every time.
- Both come from our own address. An account that had connected its email account would have had them sent from it, and counted toward its daily limit.
- The daily email goes once a day however often the job runs, from 13:00 to 16:00 UTC. A send that was refused is tried again.
- Migration 0339 adds the missing rule, so the letter can be saved. It carries the right month, counts a deal in the month it closed, leaves out sample data and deleted properties, and never mentions or reads the leaving guess. A run that was cut short carries on.
- The team's list of aging leads leaves out anyone who said stop.

**Proof.** `summaryEmails.realdb.test.ts` runs both emails on a real database through the real email service and the real unsubscribe link. 30 deliberate breaks were each caught by a test. The tests around it: 3664 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The first letters go out on February 1. Each is written by the model, as the monthly run already asked it to before the save failed.
- Five other saves are still on the list of ones the database refuses (`KNOWN_UNARBITRATED`), most of them Pax's memory.
- The value of open deals in the email is still worked out on its own. The one rule for that is being built separately.
- The footer on emails to sellers and borrowers is unchanged.
