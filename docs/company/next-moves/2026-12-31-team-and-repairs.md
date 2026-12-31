## 2026-12-31 — Repair jobs show who has them, team roles mean what they say, sequences save whole

**What was wrong.** Picking a contractor on a maintenance ticket said "Dispatched", but nobody was contacted, the ticket never showed who was picked, and the choice could not be changed. Team invitations offered Acquisitions, Marketing and Finance, which all act as a plain Member. The role box then showed those people blank, and VA was never offered. A new sequence was saved one step at a time, so a failure part-way left a short one already on, and trying again made another. The "Completed" tab on Campaigns was always empty, because no code ever marks a campaign completed.

**What changed.**

- A maintenance ticket has a "Who has the job" box: pick, change or clear a contractor. The message says RangeMeridian did not contact them. A finished ticket keeps the name and can't be changed.
- Call, Text and Email open the person's own phone or mail program, with the property, unit and problem filled in. A cleaning made from a stay leaves out its description, because that names the guest. Nothing is sent by us.
- The list shows the address, not a record number. The saved status is still `dispatched`; the screen says "assigned".
- `shared/teamRoles.ts` is the one list of roles, with a line on what each can do. The invitation, the role box and the server's checks read it. Teammates and open invitations with an old label show as Member.
- `server/middleware/roleScope.ts` had its own table and gave a retired label nothing, so a teammate saved as Finance read as Member but could not add a lead. It now gives them a Member's access. (Found by the audit.)
- Land with no street address is named by its parcel number, county and state. The first field in the query was the empty address, which turned the whole place into nothing. (Found by the audit.)
- Two phone numbers saved in one box no longer run together: Call and Text use the first.
- An admin no longer sees a blank box beside another admin.
- `POST /api/sequences` takes the steps too and saves everything or nothing. A double tap or a retry makes one sequence.
- "Completed" is now "Sent": campaigns that have gone out to somebody. Mail campaigns stay active after sending, so no status could fill that tab. A sent campaign no longer shows under Planned.

**Proof.** New tests cover each fix, three of them on a real database. Twenty-seven deliberate breaks, each caught. The tests around the first version: 3918 passed; around the audit's fixes: 1634 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Not looked at in a real browser or on a real phone.
- The New ticket form has no unit box, so only tickets tied to a lease or a stay name the unit.
- Changing or clearing the contractor on a ticket marked in progress or awaiting parts sets it back to assigned or open. No screen sets those two today.
- A ticket does not keep a history of who had it before.
- No switch on screen limits a Member to their own leads. The VA and Viewer roles do that.
- The one-step-at-a-time sequence routes stay for pages opened before this ships.
