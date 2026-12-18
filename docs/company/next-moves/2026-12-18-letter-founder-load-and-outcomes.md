## 2026-12-18 — The Letter measures founder load and states outcomes, not activity (self-operation program)

- **What.** The Letter (`/founder`) has a new "this week" section, and the 7am briefing email states the same things:
  - **Outcomes** for the last 7 days, compared with the 7 days before: new paying customers, paying customers lost, the MRR change, deals customers closed, and note payments customers received. Each one comes from a real query.
  - **Founder load**: how many times the business needed the founder ("founder touches"), the count per paying customer, and the biggest causes, which form the engineering queue for automation. A touch is a recorded item that reached the founder and that the machine did not absorb. Touches come from five places: agent asks, decision cards (not suppressed, not machine-resolved, not founder-started letter replies), witnessed sends not released by a grant or policy, support tickets handed to the human queue, and Pax appeals. Time spent is reported as **not measured**, because nothing records it.
- **One computation.** The pure projection `projectFounderWeek` + `founderWeekLines` lives in `shared/outcomes/founderWeek.ts`. The reads live in `server/services/founder/founderWeek.ts`, whose `computeFounderWeek()` is called by both `GET /api/founder/letter/week` (in `server/routes-founder-customer-outcomes.ts`, founder-only) and `server/services/founderBriefing.ts`. The Letter component (`LetterFounderWeek.tsx`) and the email render the same sentences. The send-release predicate is now shared with `pendingHandCounters`, so the Story strip and founder load cannot disagree.
- **Activity relabelled.**
  - The briefing's "Tasks Run" tile is gone. Background tasks, job health and alerts now sit in one paragraph labelled "System health (activity, not outcomes)".
  - The "New Paid" stat is removed. It counted orgs created in 24h on a non-free tier, so a trial or a comp read as paying.
  - The no-model fallbacks that asserted "All N background jobs are healthy / No manual action required" and "Pax has been notified" are removed.
  - On the Letter: the overnight task count says it is activity, the zero-task sentence no longer adds an unchecked "nothing required action", and the wedge/error tiles carry an "Activity and system health" label.
- **Pins.**
  - `founderWeekProjection.test.ts` (18 tests).
  - `founderWeekAdoption.test.ts` (13): parse-based adoption, a derived endpoint population, and an email-equals-shared-sentences behavioural pin.
  - `founderLetterWeekRoute.test.ts` (3).
  - `letterActivityIsNotAnOutcome.test.ts` (2).
  - 15 of 15 mutations turned them red.
  - The stale `founderBriefing.ts::getTopActions` entry is removed from `scripts/org-scope-route-widening.json`, because the function was deleted.
- **Not measured yet / next.**
  1. Founder time per touch: needs a recorded open→resolve duration on each store. The decisions inbox has `resolvedAt`; asks have `answeredAt`. Latency is not attention, so it was deliberately not used.
  2. Support escalations use the ticket's `createdAt`, not an escalation time, because `support_tickets` has no `escalatedAt`. Adding one would make the week exact.
  3. `server/jobs/founderWeeklyDigest.ts` still computes its own churn/new-paying figures and an "MRR" from `payments` (borrower note payments, not AcreOS revenue). It should adopt `computeFounderWeek()`.
