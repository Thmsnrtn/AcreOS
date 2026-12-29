## 2026-12-28 — Fewer replies are taken as "stop calling me", and more plain ones are

**What was wrong.** The rules that landed the same day (`2026-12-28-stop-by-channel.md`) read some replies as a request to stop calls and texts when they were not one. Four examples, each of which withdrew the person's consent:

- "You never call me back."
- "If you stop calling me I might sell."
- "Don't call me now, I'm at the hospital."
- "Stop calling this number, my new number is …"

And some plain requests were missed: "No calls please", "do not call", "cease and desist calling me".

**What changed.**

- A complaint, a condition, "not now" and a reply that gives another number to call are not requests. The three missed forms are. The rules for "stop emailing me" follow the first two as well.
- The timeline line says what can still be sent: a text about a loan they already have, or a reply within 24 hours of their own text.

**Proof.**

Every lint and ratchet step of `npm run check` passed and the commit hook type-checked it. CI runs the rest.

`channelStopRequest.test.ts` checks the wording and `channelStopIsRecorded.realdb.test.ts` posts replies through the real signed webhook to a real database. Twelve deliberate breaks each made one of them fail.

**Left open.**

- The reader goes by wording, so some requests are missed ("I'd rather you didn't call", "do not mail"). The reply is still in the inbox for a person to read.
- A consent withdrawn by a misread reply before this is not given back. Only the person can give it.
