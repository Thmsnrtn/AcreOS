## 2026-12-21 — A document sent for signature can be taken back

Written 2026-12-26.

**What was wrong**

A signing link has no expiry of its own. It works until the document's
`expiresAt` passes, up to 30 days, whatever the document's status says. Only a
cancelled assignment ever moved that date (#1668). So:

- A purchase agreement sent out with the wrong price could not be stopped. There
  was no control for it, and the seller could still sign it.
- Filing the document as cancelled, archived or draft through the document update
  route changed the label. The links went on working.
- Sending a corrected lease left the first one's links live. A tenant could sign
  the old terms after the new ones had gone out.
- The Documents page said "Awaiting signatures" about links that had expired.

**What changed**

- `server/services/esign/withdrawFromSigning.ts` (the assignment code from #1668,
  moved and renamed, logic unchanged) is the one way a document comes back.
- `POST /api/generated-documents/:id/withdraw` and a Withdraw button on the
  Documents page and the deal's purchase agreements. It asks first and says that
  nobody is told. A viewer is refused; a limited member reaches only documents
  they can open.
- One signature already made: the other links stop, the signature stays on file,
  and the page says "Signing links ended". Everyone signed: refused.
- An assignment's contract is refused with where to go instead, because
  cancelling the assignment also takes its fee off the books.
- An edit that files the document as something else ends its links, and so does a
  corrected lease for the one it replaces.

**Proof**

`tests/unit/documentsComeBackFromSigning.realdb.test.ts` goes over the real routes
and database, and opens the signer's own link after every step.
`withdrawSigningButton.test.tsx` covers the button. Eight breaks
(each expiry dropped, each caller removed, each refusal removed) each turned it red.

`documentStatusOnEdit.test.ts` pins the older rules of the same routes against a
stand-in database, which the new step could not read. It now records each
withdrawal: a refused edit makes none, a status change on a document out for
signing makes one. Three breaks each turned it red.

`npm run check`: rc 0

**Left open**

- A signature being submitted in the same instant as the withdrawal can still
  land. The document then reads as signed, never as cancelled.
- A withdrawn document can't be edited and sent again from the Documents page: the
  sender prepares a new one.
- Deleting or ending a lease does not touch a document still out for it.
