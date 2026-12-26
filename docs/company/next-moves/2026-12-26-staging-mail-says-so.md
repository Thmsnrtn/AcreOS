## 2026-12-26 — Mail sent from staging says so (first-sale re-check)

### What was wrong

Staging sends the same scheduled briefings and alerts as production, to the
same inboxes, over the test organizations the automated journeys create.
Nothing in a message said which app sent it, so a test organization's plan read
as real monthly revenue.

### What changed

server/services/emailService.ts, at the one place a message is built for the
provider: the subject passes through `subjectForThisApp`
(server/utils/deployEnvironment.ts). On the staging app it gains "[Staging]",
once. In production, locally and in CI it is unchanged.

### Proof

tests/unit/stagingMailSaysSo.test.ts (6 tests), two of which read the subject
off the message handed to the provider. The other email tests pass.

### Left open

Whether staging should send the founder briefings at all. This only makes them
recognizable.
