## 2026-12-21 — A customer no longer sees AcreOS's own alerts about them; workflow notices reach the team; Pax keeps notes; leads keep being rescored

Four defects from the operations hunt, one branch.

## What was wrong

- **Alerts.** `system_alerts` holds both the customer's alerts and AcreOS's alerts about that customer. Many of the second kind carry the customer's own account id. Every customer read filtered on account and status only. So Today and Portfolio health could show "Churn risk: Acme LLC, 78/100" or "support escalation, org #42", with the raw data behind it. Dismissing one took it off the founder's list. The support chat and two other routes read the same rows, and one of them let a customer resolve a founder alert.
- **Workflow notifications.** The "Send Notification" step saved its message for a user called "system". Every reader looks for the signed-in user, so the run said "completed" and nobody saw it.
- **Pax and notes.** Changing a lead's status with a note replaced everything already in the lead's notes. A note on a property was dropped, and Pax said it was saved.
- **Lead scoring.** The background pass scored each lead once, ever. Hot, warm and cold stayed frozen.

## What changed

- **Alerts are default-deny.** `shared/alerts/customerAlertTypes.ts` lists the types a customer may see. `server/services/customerAlerts.ts` puts that list on every customer read, on dismiss and on resolve. A customer gets a 404 for an alert they cannot see. The served row carries the record count and id sample, not the rest of its metadata. Founder reads are unchanged.
- **Two alerts are served in customer words.** The tax-certificate alerts kept a dedupe marker in their message and the real sentence elsewhere; the sentence is now served. The blocked borrower-statement alert was founder text, so the customer now gets the plain fact and its fix.
- **Support chat warnings use one fixed type.** The model used to choose the type, which default-deny would have hidden.
- **Workflow notices** go to each active team member who accepts them. There is a new setting, "One of your workflows posts a notice", in Settings → Notifications. With nobody to receive it, the step says unavailable. The member logic moved out of the Pax ask dispatcher into `server/services/orgMemberNotices.ts`, and both use it.
- **Pax notes are added, never replaced**, with the date. The append runs inside one database update, so notes saved at the same moment are kept. A property note goes in the Research Notes box on the property, not the listing description, which buyers can read. An unknown property is now refused instead of answered as updated.
- **Leads are rescored** once a day at most, 20 per run, longest-waiting first. Because it now repeats, a rescore no longer moves the lead's "last updated" (the stale-lead alert reads it), no longer pushes out a follow-up date already set, and adds a timeline row only when the score or stage changed.

## Proof

- Five new test files. Four drive the real services and tools on a real database: `customerAlertsAreDefaultDeny`, `workflowNotificationReachesTheTeam`, `paxNotesAreKept`, `staleLeadsAreRescored`.
- `customerAlertsAreDefaultDeny.test.ts` finds every alert writer by parsing the server, and fails on a type with no declared audience, on a type it cannot read, and on a new reader of the table.
- Mutations: 21 of 21 red, each file restored and compared.
- Neighbours: 126 files, 1,908 tests. Two failed, both in `landStatusSaysWhatItKnows` because `server/storage/paxNotes.ts` was a new writer of properties; it is now classified there and in `propertyWritersPopulation`. Then 315 files that scan the source tree, that one included: 4,611 of 4,611 green.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- `update_deal` in `server/ai/tools.ts` still writes its note over the deal's notes. Same shape as the lead defect, not in this scope.
- A workflow notice goes to every active member, including one who may only see the leads assigned to them. The Pax ask and borrower-message notices already work this way.
- The support chat's `send_proactive_warning` lets the model name the alert type. `supportAgent.ts` is another lane's file, so it is untouched: those rows are recognised by their fixed title instead. A fixed type at that one write would be cleaner.
- If someone has the property page open and edits Research Notes, the page saves its whole copy and can overwrite a note Pax added meanwhile. That is how the page already saved.
- Two scorers write `leads.score`. The background one now replaces a score from the on-demand enriched scorer after a day. The enriched result stays in its own history table.
- The scoring job still reads at most 100 active accounts, in no order (`server/jobs/leadCampaignJobs.ts`).
