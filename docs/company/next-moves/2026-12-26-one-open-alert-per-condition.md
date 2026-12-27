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
- "Multiple notes became delinquent" sees a note only on its first late day, so
  its check is quiet the next day whether or not anyone paid. That alert now
  closes when none of the notes it named is late any more, by the same late
  rule the book uses. Until then it stays open and says how many are left.
  Another five notes going late is news: a new alert, which also carries the
  earlier notes that are still late, even if the earlier alert was dismissed.
- The first run for an organization folds the copies the old job left into one,
  so the backlog goes down as the job runs. There is no migration and nothing is
  deleted here: closed rows leave through the existing 30-day clean-up.
- Two workers running the same organization at once cannot both insert: the
  read and the write share a lock per organization and condition.

server/services/today/accountItems.ts: a comment that described the old
stacking.

### Proof

tests/unit/oneOpenAlertPerCondition.realdb.test.ts (14 tests, real Postgres):
eight of the first nine fail against the alerting.ts on main, and four of the
five on late notes fail against this branch's first version, which closed that
alert after a day. The org-scope ratchets and
the alert readers' tests pass. `unreachedExportsShared` drops by one because the
shared severity order now has a server reader.

### Left open

- "Revenue drop" counts notes paid off or defaulted in the last seven days, so
  its alert closes when that week has passed.
- Alerts written elsewhere (about 25 other places insert into system_alerts)
  are unchanged.
- An organization the job does not visit (paused or cancelled) keeps the copies
  it already has.
- A reader that lists alerts created in the last 24 hours now shows a condition
  on the day it is raised, not every day it stays true.
