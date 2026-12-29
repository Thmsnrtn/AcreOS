## 2026-12-28 — Follow-ups, notes and new leads that went missing

**What was wrong.**

- Saving an edited sequence deleted all its steps and added them again, one request each. An enrollment that came due in between found no step and was marked completed, so its follow-ups never went out. A step added or removed early on also moved everyone enrolled to the wrong message.
- In the same dialog, "Add Step" and the step's delete button also submitted the form. Adding a step saved an empty one and closed the dialog.
- The Research Notes box on a property saves its whole text. A note Pax or a teammate added while someone typed was replaced by the older copy.
- A person limited to the leads assigned to them could add a lead and then not see it, because it belonged to nobody.
- Import history did not follow the assigned-leads rule.

**What changed.**

- One save changes the sequence and its steps in one write (`server/storage/sequenceEdits.ts`). A step that was already there keeps its id, and everyone enrolled is moved with the step they last got, so nothing is sent twice and nothing after their place is skipped. The reorder call uses the same write. One step can no longer be deleted by itself while people are enrolled: a page opened before this deploys saves that way, and would have sent everyone the sequence again from its first message. It is told to refresh, and nothing changes.
- Before sending, the processor reads again where the enrollment stands, so an edit, a pause or a cancel made after the due list was read counts. It reads the steps again after sending.
- The step buttons only change the list.
- The box saves through `PUT /api/properties/:id/research-notes` and says which text it started from. What was added meanwhile stays, and the box shows it with a message. If two people rewrote the same words, both versions are kept. It merges rather than refuses because the box also saves when the page closes, when nobody could answer a refusal.
- A lead a limited person adds is assigned to them when no rule assigned it: the Add lead form, a photo, a capture from the road, or Pax. Nothing changes for anyone else.
- Import history follows the assigned-leads rule.

**Proof.** Four new test files, three of them on a real database through the real routes and the real sequence processor. With main's code put back, 30 of the 54 tests in them and the property page's file fail. 44 deliberate breaks each fail a test; four needed a stronger test first. The 384 test files that touch what changed pass; eleven older ones were updated to say what is true now, with dated notes. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Enrollments already completed by the old save stay completed. Nothing recorded why, so they can't be told from ones that finished.
- A new sequence is still created with one request for it and one per step, so a lost connection can leave it short of steps. Nobody is enrolled yet at that point.
- A step moved in front of someone's place is not sent to them. The dialog has no way to move a step; only the reorder call does.
- Leads limited people added before this stay unassigned until someone assigns them.
- Pages opened before this deploys still save Research Notes the old way until they are reloaded.
- Two other items on the list were already fixed: Pax's note on a deal is added under the notes that are there (#1644), and a PDF bid is read (#1662).
