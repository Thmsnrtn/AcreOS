## 2026-12-21 — The staging walkthrough says why it stopped, and a timed-out check raises its alarm

**What was wrong.** Every scheduled Customer Journey Audit from 2026-12-18 22:25 UTC to 2026-12-22 was cancelled at its 60-minute limit, 12 runs in a row, and no issue was opened. Two things combined:

- The Pax check never got an answer. It only watched for one, so it waited a full minute, three times, at each of 18 screen sizes. If Pax refused the message, the page was already showing the reason and the check did not read it.
- GitHub calls a job that runs out of time cancelled, not failed, and skips every later step, the ones that raise the alarm included.

**What changed**

- `tests/e2e-customer-journey/pax-answer.ts`: the wait ends as soon as the page shows a refusal, and the failure repeats the page's own words and the status the chat request got. Silence still waits the full minute, and is reported as silence.
- The four scheduled checks that raise an alarm (Customer Journey, Desktop-feel, Customer Surface Monitor, Borrower Cookie-Session) each give the checking step its own limit, shorter than the job's. That step then fails and the alarm steps run. Normal runs take 1 to 24 minutes; the new limits are 15 to 45.
- In the two audits, Playwright stops itself five minutes before the step limit, so its report is still written.
- An alarm step now also runs when the "nothing was tested" gate fails. Before, that failure silenced it.
- The two audit scripts ignored Playwright's own exit code, so a run stopped with no failed test yet would have been reported as passing. It is now a failure.

**Tests.** `scheduledAlarmsAlwaysFire.test.ts` reads every scheduled workflow that raises an alarm, and runs both real audit scripts against a stand-in for Playwright. `paxAnswerWait.test.ts` covers the wait. Eight deliberate breaks each turned one of them red. A real Playwright run stopped by its own limit was checked by hand: it writes its report, lists the unfinished tests as skipped, and exits 1.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Not done**

- Why Pax gives this account no answer is not known. The likely cause is the account's Pax balance or trial, because none of the commits between the last good run and the first bad one looks related. The next run after this lands will say. The desk was asked to look at the account on staging.
- The new step limits have not run on GitHub yet; the first scheduled or manual run after landing is the proof.
- Scheduled workflows that raise no alarm at all (security scan, uptime probe, schema reconcile, nightly self-test) are unchanged.
