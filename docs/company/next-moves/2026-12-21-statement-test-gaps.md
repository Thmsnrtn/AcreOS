## 2026-12-21 — Tests for three statement and email-stop rules nothing was checking

**What was wrong.** The audits of #1680 and #1702 named three rules that could be broken without a test noticing. The code was right in each.

**What changed.** Tests only, plus one line of clean-up.

- "Stop emailing me until June" is a pause, not a stop for good, so it stays for a person to read.
- When a part payment that was only being held bounces, the statement says it came off the held money, not off principal and interest.
- When one payment brings new money and also uses held money, the statement shows what the borrower sent that day, on both loan books.
- Two unused imports removed from `server/services/digest.ts`.

**Proof.** Five deliberate breaks each fail a test. 61 neighbouring test files pass (944 tests). `npm run check`: rc 0.

**Left open.** Nothing new.
