## 2026-12-26 — Account notice emails carry their text (first-sale re-check)

### What was wrong

The alert email template read its text from a field no sender fills. All three
emails that use it arrived with a headline and a button and nothing between.

### What changed

server/services/emailService.ts: the template renders the text its senders
pass. It is plain text, so it is escaped; a blank line starts a paragraph and a
newline breaks the line.

### Proof

tests/unit/accountNoticesCarryTheirText.test.ts (4 tests; 3 fail on main) and
the other email tests.

### Left open

The day-30 email uses this template. Its wording is corrected in a separate PR
of the same day, which should land with or before this one.
