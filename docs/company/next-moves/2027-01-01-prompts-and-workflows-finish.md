## 2027-01-01 — Scheduled prompts follow the plan's limits, and a cut-off workflow never hangs

**What was wrong.** Three kinds of work that run on their own had gaps.
- A scheduled Pax prompt ran without looking at the plan's monthly messages, the included AI, credits or the day's AI budget, and its answers weren't counted. An account that Pax had stopped answering in the chat still got its scheduled prompts.
- A prompt set up by a teammate kept running after that teammate was taken off the account.
- A workflow that was in the middle of its steps when the app restarted stayed "running" for good. The steps left never ran, and nothing said so.

**What changed.**
- Scheduled prompts and the chat now start a message through the same function, so they meet the same limits, and each answer counts as one message. A run that fails or gives no answer isn't counted or charged. No limit or number changed.
- When a limit stops a prompt, the run is listed as "Skipped — limit reached" with the reason, and the prompt keeps its usual time. The team is told once, in the app and by email, not at every run. It starts again by itself when there is room: a new month, a bigger plan or added credits.
- The day's AI budget can run out and come back often, so that notice goes out at most once in 30 days.
- A prompt whose person is no longer on the team is turned off at its next run, with the reason, and the team is told once.
- A running workflow now saves its place before and after every step, and shows that it is still being worked on. If that stops for 5 minutes, the same check that wakes waiting workflows takes it over. Between two steps, it goes on from there.
- If a step had started, such as an email, nobody can know whether it went out. The run ends as failed, names the step, and nothing in it is sent again.
- Runs already stuck from before get one hour, then end as failed with the reason. Nothing in them is sent.

**Proof.** Real database, with Pax's answer, the safety check and the mail service replaced, so nothing was sent. The tests stop a worker between steps, in the middle of an email, in a wait and before the first step; wake it again after another has taken over; run two checks at once; and run a step longer than the 5 minutes. 48 deliberate breaks were each caught by a test. The tests around it: 8315 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A teammate who is put back on the team has to turn their prompts back on.
- The chat's limit on messages per minute isn't applied to scheduled prompts.
- A step that only changes a record, such as a status, also ends the run when it is cut off, because its result can't be known either.
