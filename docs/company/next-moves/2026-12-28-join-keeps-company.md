## 2026-12-28 — Joining a team keeps your own company and opens the team's

**What was wrong.** Accepting a teammate invitation tidied away the person's own
company when it looked empty, and "empty" was judged from four kinds of record out of
many. When it was kept, the person landed back in their own company with nothing
saying how to reach the team they had just joined.

**What changed.**
- Accepting an invitation never removes a company.
- It opens the team that was joined. The person's own company stays in the company
  switcher.
- A company picked in the switcher is the one that opens, even if it was never set up.
- On a new device, with nothing picked yet, someone whose own company was never set up opens the team they
  joined. Someone who set theirs up, or pays for it, opens their own.
- The notes walk-through test counts its days from the lender's today. It counted from
  UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.
- Five registers of customer-record reads lose the entry for the deleted code (purpose-ledger debt 228 → 227).

**Proof.** `joiningKeepsYourCompany.realdb.test.ts` accepts invitations through the real
route and asks the real middleware which company the next request works in: a company
holding only bought notes, an empty one, a paid one, one picked before it was set up, a new device, and someone later
removed from the team. `orgSwitcherNamesTheActiveOrg.realdb.test.ts` now starts from a company its owner uses, and says what the switcher shows when they never set it up. All 9 deliberate breaks were caught. All 299 test files that name a changed file or walk the whole code pass.

Every lint and ratchet step of `npm run check` passes and the commit hook
type-checked it. CI runs the rest.

**Left open.**
- A teammate who never uses their own company still gets its sign-up and trial emails.
- The choice of company is remembered per browser for 30 days, not per person.
