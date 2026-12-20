## 2026-12-20 — N-G7 + N-G2: what a borrower reads is addressed to the borrower, and cites §1026.41 only where it applies

**Defect.** The bar (f) note_investor audit (`docs/evidence/2026-12-08/bar-f/bar-f-note_investor.md`, rank 7, N-G7) found that borrowers were reading legends written to the operator:

- The portal told the borrower its figures were "computed from data you provided" and that they should "verify… with your attorney or CPA" (`RequiredDisclaimer type="worksheet"`).
- The lender's §1026.41 periodic statement told the borrower it "may be incomplete or contain errors" (`DISCLAIMER_WORKSHEET`).
- The portal account statement and the payoff quote PDF said nothing at all about who AcreOS is.

**Change.** There is now one borrower-addressed legend, `shared/notes/borrowerLegend.ts`. It takes the lender's name and the brand. It says:

- the lender keeps the loan account;
- AcreOS is the software the lender uses, and is not the lender or the servicer;
- AcreOS does not hold the borrower's payments;
- a figure that looks wrong is a question for the lender.

If the lender's name is blank, the legend reads "your lender". It never uses a stand-in word.

**Where the legend now appears.** Every one of these goes through its real renderer:

1. The portal page: `RequiredDisclaimer type="borrower" lenderName={data.lenderName}`. This is a new type; the `worksheet` type is unchanged on operator surfaces.
2. The periodic statement (`periodicStatements/pdf.ts`), in place of `DISCLAIMER_WORKSHEET`, in the servicer's name.
3. The portal account statement (`borrower/statementPdf.ts`), at the end, wrapped to the page. The route no longer sends the stand-in word `'Lender'` as the lender's name.
4. The payoff quote PDF (`routes-borrower.ts` `renderBorrowerPayoffQuotePdf`). The lender's name is read from `organizations` before the PDF starts streaming, the same way the payoff-letter route reads it.

**Left out on purpose.**
- The settlement-rail payoff letter. It already says AcreOS does not receive or hold payoff funds, and it also goes to closing agents.
- The borrower Form 1098 copy. Its posture is founder item N-G6.
- `DISCLAIMER_WORKSHEET` and its operator callers (due diligence, Dodd-Frank, documents). These are untouched.

**N-G2, same file.** The periodic statement said "This statement is provided pursuant to 12 C.F.R. §1026.41" on every originated note, including raw-land contracts that the 2026-06-02 ruling (`docs/legal/acquired-notes-1026-41-ruling.md` §1) puts outside §1026.41.

- It now cites §1026.41, in both the footer and the PDF Subject, only when `statement.loanType === "acquired_note"`. An acquired-note statement exists only after all four predicate gates pass.
- An originated note carries no dwelling or consumer fact, so its statement keeps the cycle line and makes no statutory claim.
- Generation is unchanged: the predicate still returns `qualifies: true` for originated notes, and the statements still go out. Only the claim changed.
- If originated notes ever record dwelling and consumer facts, the claim can follow them.

**Proof.**
- `borrowerLegendIsBorrowerAddressed.test.tsx` (12 tests, including two for N-G2: originated makes no claim in the text or metadata, and acquired still cites). It covers the legend's contract, then each artifact in the population rendered for real: the component, the portal source (comments stripped), the periodic statement through a recording pdfkit stand-in, and the account statement through jsPDF. Every artifact is checked against the operator phrases.
- `borrowerPayoffQuoteRoute.test.ts` (7) now pins the legend line in the lender's own name.
- Mutations: 14 of 14 red. Three are N-G2: always cite, never cite, and an unconditional Subject. For each of the four artifacts, both dropping the legend and ignoring the lender's name were tried. The rest covered the legend losing "not your lender or servicer", the blank-name capitalisation, and the `'Lender'` stand-in coming back.
- Neighbouring tests: 44 files, all passing.

**The rest of the audit's code cures, checked against main on 2026-12-20.** N-G3 (the SCRA result is a recorded enum), N-G4 (the lien release carries `DISCLAIMER_DOCUMENT_TEMPLATE`), N-G8 (no platform `IRS_TCC`), N-G9 (a notice is refused when the lender identity is missing) and N-G10 are already cured. Only the warning half of N-G5 (a state late-fee cap check in `notes/servicedLateFees.ts`) is still open.
