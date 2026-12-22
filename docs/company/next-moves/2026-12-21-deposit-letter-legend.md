## 2026-12-21 — Deposit disposition letter carries the document legend (B-G4)

**What changed.** `buildDispositionLetter` (`server/services/rental/depositDisposition.ts`) now ends with AcreOS's standing document legend, `DISCLAIMER_DOCUMENT_TEMPLATE`. The lease signing packet already printed it (B-G2). This is the bar (f) Buy-and-Hold gap B-G4: the letter a tenant receives ended only with "Prepared from the lease ledger …", with no not-legal-advice or attorney-review line. The provenance line stays, and the legend follows it. Template version `2026-07-30-v1` → `2026-12-21-v2`; the version is stored on the deposit row when a letter is generated.

**Why.** Desk cure 2 (#1043 comment 7898459936). It blocks Buy-and-Hold bar (f), which closes by read-back on landing.

**Proof.** `tests/unit/acreosDocumentsCarryLegend.test.ts` gains a describe for the letter: three shapes (full refund, itemised deductions, deductions beyond the deposit). Each ends with the legend exactly once and keeps the provenance line.
- Against main: 3 red. With the change: 18/18.
- Mutation: the legend swapped for `DISCLAIMER_WORKSHEET` → 3 red.
- Neighbours (every test naming the letter, its route or its version): 49/49.

**Not changed.** The client still says letter generation "isn't available yet" (`rent-roll.tsx`); the route is API-only, as the bar (f) record notes.

**Next.** Desk: audit and read-back. Cures 1 (B-1 register line) and 3 (tenant erasure) follow as their own PRs.
