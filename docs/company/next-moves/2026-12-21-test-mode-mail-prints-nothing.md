## 2026-12-21 — "Test mode" mail prints nothing on a customer's own Lob key

**Seat:** cloud lane. Found by a read of the Land vertical on main `daf962d46`.

### What was wrong

- The campaign send dialog says "Test mode active. No actual mail will be sent or charged." Test is the default mode. For an org mailing on its own Lob key, `DirectMailService` picked that key and never looked at the mode. With a **live** key, "Send test mail" printed and billed every selected lead. The older path (`lobService`) already had the guard; the campaign path did not.
- A test piece, or a piece Lob rejected, was counted as "mailed in the last 90 days". After a test run, the real mailing was refused for every lead, with no way round it.
- `PATCH /api/direct-mail/mode` had no permission check, so a member or VA could switch the whole org to live. The organization settings route already refuses that.

### What changed

- `server/services/directMail.ts`: in test mode a live own key is never used. The piece goes to the platform's Lob sandbox, or is refused when there is none. An own test key is still used as it is, and live mode is unchanged.
- `server/routes-campaigns.ts`:
  - a test or simulated piece is recorded as `test`, not `sent`;
  - a piece whose answer was lost (timeout or 5xx) is recorded as `unconfirmed`, not `failed`, because it may have been printed;
  - changing the mail mode needs settings access.
- `server/services/preMailDedupe.ts`: `failed` and `test` pieces no longer count as recent mail. `unconfirmed` ones do, so nobody is mailed twice.
- `mailing_order_pieces.status` is free text, so there is no migration.

### Proof

- `mailTestModePrintsNothing` drives the real service with a fake Lob: 4 cases.
- `preMailDedupeCountsOnlyMailedPieces.realdb` runs the scanner on real Postgres over one piece of each status.
- `mailModeNeedsSettingsAccess` drives the real handler.
- `campaignMailFailedPieceIsRefundedWithItsRecord` gains the recorded-status cases. Its "unknown outcome" pin moves from `failed` to `unconfirmed`, dated; the charge rule it pins is unchanged.
- 4 files, 27 tests. Mutations: 7 of 7 red (own key ignores mode; own test key replaced; dedupe counts all; unconfirmed not counted; test piece recorded as sent; unknown recorded as failed; no permission gate).
- Neighbours: 57 files, 856 tests pass.
- `npm run check`: rc 0.

### Left open

- Test pieces sent before this change are stored as `sent` and cannot be told apart from real ones, so they keep blocking for 90 days.
- Test pieces still add to a campaign's Total sent. #1601 changes that line, so it is left for after #1601 lands.
- The offer-letter queue and borrower letters go through `directMailService.sendLetter`, which takes no mode. The org's test switch does not reach them. Whether it should is a product question.
