## 2026-12-28 — Opening an analyzed document no longer uses messages

**What was wrong.** An analysis saved a document's risks and key terms, and nothing read them back. Each time a document was opened, the page asked the AI for the risks, the terms and the summary again: up to three messages a visit, and answers that could differ from the last ones. A team that had used its messages could not see an analysis it already had. Every key term was labelled "clause", whatever it was.

**What changed.**

- Opening a document reads back the saved risks, terms and summary. No AI is asked and no message is used (`savedFirst` in `server/routes-document-intelligence.ts`). It works with no messages left and with no AI connected.
- The analysis writes the summary too, and it is saved in a new column (migration 0335). If only the summary fails, the rest is kept and the summary is asked for when someone opens the document.
- An answer that was never saved is asked for once, then kept.
- Runs before 2026-12-21 could save an empty list when the AI had failed. Those empty lists are asked for again.
- A key term shows its importance. That is what the AI actually returns.

**Proof.** 12 deliberate breaks in the new code each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- "Run AI analysis" still asks the AI again, on purpose. It counts as one message.
- `GET /api/document-intelligence/documents/:id/text` reads the file again each time. No screen uses it.
