## 2026-12-21 — The product is called Eighty Chains everywhere a person reads it

This is the words part. It is built on top of the name-and-address change (#1650)
and the look, and includes their commits until they land.

### What was wrong

The product was renamed. Pages, emails, help, letters, PDFs, error messages and
what Pax says all still used the earlier name.

### What changed

- Every page, email, help article, guide, error message, PDF, Pax instruction
  and public file now says Eighty Chains. Files a customer downloads are named
  `eighty-chains-...`.
- Text the app had already stored under the earlier name (a white-label footer,
  a seeded template note, a flag description, our own ad profile, Pax's
  signature on old ticket replies, a white-label name saved as our own) is shown with the current name. No stored
  row was changed. `server/utils/storedProductName.ts`.
- The line under the logo no longer says "Land Investor OS" and the like. It
  says who the workspace is for: "For land investors", "For landlords".
- `docs/voice.md` §0 says how the name is written and said. The decision is in
  `docs/company/founder-decisions-2026-12-22-eighty-chains.md`.
- `tests/unit/oldNameStaysGone.test.ts` reads all customer-facing text through a
  parser and fails when the earlier name comes back.
- Tests that proved "our name is not on a customer's mail" looked only for the
  earlier name. They now look for both.

### Proof

Every test file the rename changed, and the tests that read the changed copy,
were run: 397 files. The ones that needed a fix were fixed and run again. After
the change was replayed on top of the look, the 211 test files it edits were run
again, the 13 database ones included: 3,108 of 3,108 pass.

Each new check was watched failing: the earlier name put back in a page, an
email, a template, a JSON file, an HTML title, a Markdown title and a download
name; each part of the parser switched off in turn; an "OS"
label put back in the menu, the word table and the app name; each read of stored text
taken away; a shared notice, the survey and the sign-in page made to print our
name on a white-label page.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- Terms, privacy policy, data processing agreement, riders, contract clauses and
  consent wording keep the earlier name until the founder approves the text. So do
  the statements made in the product's name that go with them: the disclaimers on
  reports and worksheets, the renewal and cancellation notices, the borrower
  erasure letter, the privacy request and privacy settings wording, and the
  texting-consent notes. The check in `oldNameStaysGone.test.ts` lists each one.
- `/compare/acreos-vs-*` page addresses, the newsletter address and the brand's
  internal slug keep the earlier name. Changing a public address needs a redirect.
- Browser tab titles end in "· Eighty Chains" for white-label organizations too.
  They did before, under the earlier name.
- The email sender name, the uptime monitors and the public status page are set
  outside this repository and still need changing by hand.
