## 2026-12-26 — One open alert per condition (first-sale re-check)

### What was wrong

The daily alert job wrote a new row for a condition every time it ran and
nothing ever closed one. Six leads going cold for a month left about thirty
open copies of the same alert. The founder briefing counts open alerts, so its
"unresolved alerts" figure measured how many days the job had run, not how many
things were wrong, and a real problem could not be seen in it. The email that
follows a new alert went out again for the same condition the next night.

### What changed

server/services/alerting.ts

- One open alert per organization and condition. When the condition is still
  true, the open row is updated in place with today's figures; no second row and
  no second email. It is raised again only when it gets more severe.
- When the condition clears, the open alert is closed.
- The first run for an organization folds the copies the old job left into one,
  so the backlog goes down as the job runs. There is no migration and nothing is
  deleted here: closed rows leave through the existing 30-day clean-up.
- Two workers running the same organization at once cannot both insert: the
  read and the write share a lock per organization and condition.

server/services/today/accountItems.ts: a comment that described the old
stacking.

### Proof

tests/unit/oneOpenAlertPerCondition.realdb.test.ts (9 tests, real Postgres):
eight of them fail against the previous alerting.ts. The org-scope ratchets and
the alert readers' tests pass. `unreachedExportsShared` drops by one because the
shared severity order now has a server reader.

### Left open

- Alerts written elsewhere (about 25 other places insert into system_alerts)
  are unchanged.
- An organization the job does not visit (paused or cancelled) keeps the copies
  it already has.
- A reader that lists alerts created in the last 24 hours now shows a condition
  on the day it is raised, not every day it stays true.
