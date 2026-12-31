## 2026-12-31 — Workflows do what the builder shows

**What was wrong.** The workflow builder opened blank, or with the last workflow's text, whichever one was clicked. Turning a workflow off did not stop runs already waiting: a lead parked on "wait 3 days, then email" was still emailed. Editing a workflow during a wait could send a step twice or miss one. The builder told people to write `{{lead.firstName}}`, which the engine could not fill in, so the braces were sent as typed. None of the five Pax skills in its list existed. A notice ignored its title. "Update record" with a mistyped field reported success and changed nothing.

**What changed.**
- The builder always opens on the workflow that was clicked, and blank for a new one. A failed save leaves the form as typed.
- Turning a workflow off ends its waiting runs in the same moment. Each run shows "Last run stopped early" and why. Turning it back on does not bring them back. The engine also reads the switch right before every step, so a run in progress stops too. A run started on purpose while the workflow is off (a test or a scheduled task) still finishes.
- A waiting run finishes with the steps it started with, whatever is edited meanwhile. They are kept in the run's existing `resume_state`, so there is no migration. Older waiting runs are matched step by step by id, and a step since removed is marked skipped. The builder says this when you edit.
- `{{lead.…}}`, `{{property.…}}`, `{{deal.…}}` and `{{payment.…}}` now fill in, and the short names still work. The builder suggests only what the chosen trigger can fill in. Both sides read `shared/workflows/workflowFields.ts`.
- A name nothing can fill in fails the step and is named in the reason. Nothing is sent with braces in it.
- The Pax skill list comes from the skill registry, limited to skills that need only the record the trigger is about. Where none fits, the choice is not offered. An older step with a made-up skill still opens and says so.
- "Update record" refuses a field that does not exist, or that a workflow may not change, and suggests common ones.
- A notice carries its own title.

**Proof.** Two new test files, 60 tests: one runs the real engine on a real database, the other renders the real builder and fills in every name it shows. 1,726 tests in the 93 files that touch this code pass. 44 deliberate breaks were made and all were caught, two of them only after the tests were tightened. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Saved workflows that use a name that never existed used to send the braces. They now stop at that step and say which name.
- Deleting a workflow stops its runs but also deletes their history, as before, so there is no "stopped" line to read.
- The lead enrichment skill is not offered: it needs a property linked to the lead, and a new lead has none.
- The "Additional parameters (JSON)" box on a skill step still ignores typing that is not valid JSON.
- Conditions in the builder still take a free-text field name with no check.
