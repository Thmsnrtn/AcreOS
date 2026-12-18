## 2026-12-18 — Tax (g) T-2: "bring in your certificates" registered (cure for the Tax (g) re-pass)

**Why.** The desk's Tax (g) claims re-pass (2026-12-18, at main 3eabe6489) passed every Tax claim except T-2. The onboarding data step for a tax investor says "Load sample data to see the workspace live, then bring in your certificates". The capability is true, because bulk CSV import landed as #1468. But no line in `scripts/audit-public-claims.ts` traced the sentence, as #1468's own entry said would be needed.

**What landed.**
- **Register line.** One in-app register line, anchored on `bring in your certificates`. Its claim states the scope: from a CSV file, every row previewed on the same rules as a single certificate, and the import writes all of them or none.
- **Backing source.** One backing source in the batch E pattern ("Bar (g) T-2 — …"). It cites:
  - the two import routes;
  - `decideTaxCertificate`, shared with the single create;
  - the import service functions;
  - the dialog and both #1468 test files.

  It states the scope honestly: CSV only, at most 2,000 rows, owner or admin only, sale date YYYY-MM-DD, owner address and record links refused by name, duplicate refusal, and exact county matching.
- **Pin.** `tests/unit/taxCertificatesClaimRegistered.test.ts` (11 tests).
  - **Single-source verify.** It verifies the claim against the T-2 source ALONE. The truth engine credits each token to the first source that contains it anywhere, so the audit's own OK was satisfied by unrelated paragraphs; for example, /trust's arbitration source supplies "bring".
  - **Scope checks.** It checks every scope statement against the code it describes, by parse where it can.
- **Mutations.** 8/8 red:
  - claim unregistered;
  - a source token removed (the audit stays green, the pin goes red: that is the engine floor this closes);
  - row cap changed;
  - xlsx accepted;
  - role guard dropped;
  - schema made non-strict;
  - onboarding copy reworded (audit red too);
  - the import row bypassing the shared decision.

**Next.**
- On landing, Tax (g) moves to PROVEN through the ledger-update PR, with no re-pass re-run (the desk's re-pass record is the re-pass).
- G2-5 unlocks Tax in-app claim publication. Public marketing stays held for the founder's P-6 call.
- Tax then stands at 7/8 rows PROVEN, with only (h), the founder graduation call, open.
