## 2026-12-28 — Fewer replies are taken as "stop calling me", and more plain ones are

**What was wrong.** The rules that landed the same day (`2026-12-28-stop-by-channel.md`) read some replies as a request to stop calls and texts when they were not one. Four examples, each of which withdrew the person's consent:

- "You never call me back."
- "If you stop calling me I might sell."
- "Don't call me now, I'm at the hospital."
- "Stop calling this number, my new number is …"

And some plain requests were missed: "No calls please", "do not call", "cease and desist calling me".

**What changed.**

- A complaint, a condition, "not now" and a reply that gives another number to call are not requests. The three missed forms are. The rules for "stop emailing me" follow the first two as well.
- Each of those exceptions counts only when it belongs to the request itself. "Stop calling me, you have called five times today" and "Call me one more time and I will sue. Stop calling me." are recorded: words elsewhere in the message do not undo a plain request. When in doubt, the request is recorded.
- "You" is read as the one who never called only where a clause can begin. In "I told you do not call me" and "Thank you, don't email me" it is the person being asked, and the request is recorded. A bare "You do not call me" can be read either way, so it is recorded: a wrong record costs a call, a missed one means calling somebody who asked not to be called. "You don't call me back" and "You never call me" are complaints.
- "Don't call me now" is left alone only when everything after it says what they are busy with or when to call instead. "Don't call me now, I am serious", "I will call the police" and "I'm sick of you people" are recorded.
- The timeline line says what can still be sent: a text about a loan they already have, or a reply within 24 hours of their own text.

**Proof.**

Every lint and ratchet step of `npm run check` passed and the commit hook type-checked it. CI runs the rest.

`channelStopRequest.test.ts` checks the wording and `channelStopIsRecorded.realdb.test.ts` posts replies through the real signed webhook to a real database. Every reply the audit listed is a test case, and one test reads 3,454 made-up replies (ten requests, each with 22 openings and up to 16 endings) and fails if any is missed. 7,350 more, each "Don't call me now" with a different reason, were read with the rules on main and with these. The 684 these leave alone say only that the person is busy, or when to call. Fifty deliberate breaks, ten of them in the newest rules, each made a test fail.

**Left open.**

- "Don't call me now" with a reason the list does not know ("I'm at my son's game") is recorded, so they will not be called until they say otherwise.
- "Stop emailing me, I am at work" is still left for a person to read, as before.
- The reader goes by wording, so some requests are missed ("I'd rather you didn't call", "don't call me right now or ever", "do not mail"). The reply is still in the inbox for a person to read.
- A consent withdrawn by a misread reply before this is not given back. Only the person can give it.
