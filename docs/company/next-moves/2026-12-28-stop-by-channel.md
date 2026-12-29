## 2026-12-28 — "Stop calling me" and "stop mailing me letters" in an email are recorded

**What was wrong.**

Someone who answered an email with "stop emailing me" was opted out of email. Someone who wrote "stop calling me" or "stop mailing me letters" was not opted out of anything. Their reply was stored, and the next letter or text still went out.

**What changed.** A founder decision of 2026-12-28: record it for the channel they named.

- "Stop calling me" and "don't text me" withdraw the consent to be called and texted. One consent covers both, so asking for either to stop stops both. The withdrawal is written to the consent record with their words.
- "Stop mailing me letters" sets a new date on the lead, `mail_opt_out_date` (migration 0332, one nullable column). Campaign letters, letters waiting out their 30-minute hold, offer letters and single letters all read it through one rule, `leadMayBeMailedSql` / `leadHasStoppedMail`.
- Email and the channels they did not name keep working.
- Every lead in the organization with the same phone number, or the same street address and ZIP code, is marked too.
- The lead's timeline quotes their words and says what stopped. The lead page shows "Asked for no letters" with the date.
- No lead form, import, bulk edit or workflow can set or clear that date. Merging two leads keeps it.
- A question ("why did you stop calling?"), a limited request ("please don't call before 5") and a new address are not taken as requests to stop. Nor is a complaint ("you never call me back"), a condition ("if you stop calling me I might sell"), "don't call me now", or a reply that gives another number to call. The email reader follows the first two as well.
- "No calls please", "do not call" and "cease and desist calling me" are read as requests.

**Proof.**

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

`channelStopRequest.test.ts` checks the wording. `channelStopIsRecorded.realdb.test.ts` posts replies through the real signed webhook to a real database and then tries every path that addresses a letter to a lead: each one took the lead before the request and refuses it after. Each deliberate break of the rules made one of these tests fail.

**Left open.**

- The reader goes by wording, so some requests are missed ("I'd rather you didn't call", "do not mail"). The reply is still in the inbox for a person to read.
- "Stop contacting me" still stops email only.
- A lead added later at the same phone number or address is not covered.
- Bills, statements and texts about an existing loan are not affected.
- Merging a lead that asked for no calls into one with a different phone number keeps the second lead's consent.
- Nobody at the organization can undo a request for no letters in the app.
- The bare word "mail" ("stop sending me mail") is read as letters.
