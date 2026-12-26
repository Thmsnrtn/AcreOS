## 2026-12-22 — Duet parked lane: Pax records a short-term-rental stay

Ledger item targeted: short_term_rental (c) Pax wiring, the record-change half named in the bar scorecard (`server/ai/strTools.ts` had three reads and no record path). No status claim; the desk grades.

Why: Pax could read an STR property's stays, occupancy and underwriting call, but only the Bookings tab and the operator's own CSV import could write the `reservations` ledger those reads come from.

Done:
- `record_str_stay` (`server/ai/strRecordTools.ts` `paxRecordStrStay`, case and definition in `server/ai/tools.ts`): the same row `POST /api/properties/:propertyId/reservations` writes, under the same rules. The property must be this org's; a named unit must be this org's and on that property; check-out must be after check-in; nights come from the shared `windowNights`; channel and status are the ledger's own enums; status defaults to booked; the unique-index conflict is refused, not swallowed. An amount not given stays null, never 0. Records a stay already taken; collects nothing, syncs no channel, contacts no guest.
- Two deliberate differences from the route, both stricter. No guest name and no notes are taken, matching the STR reads, which never shape guest PII. And the same-stay guard ignores the guest name: the route keys on (dates, channel, guest), so a nameless Pax record would slip past a stay the operator already recorded with a name and be counted twice. Any non-cancelled stay with the same dates, channel and unit refuses.
- The writer has its own module because `tests/unit/paxStrTools.test.ts` pins `strTools.ts` as read-only with no guest columns; that guard caught the first draft, which put the writer there. It is named `*Tools.ts` so `tests/unit/paxCoverageRelayRule.test.ts` counts it as a tool module rather than an unregistered surface reaching the STR reads. `strTools.ts` now only exports its property and date checks for the writer to share.
- Registered like the other ledger records: underwriting and documents role lists, app intents (door finance, scope financial_write), a pax-controls record line on the deals rail, a capability row (family str, receipt "own"), the regenerated capability inventory doc, and a `write-pinned-absent` resolver disposition. It leaves one "What Pax did" receipt; `paxReceiptsAreComplete.test.ts` has its fixture (its db mock gained an ordered per-read queue and `onConflictDoNothing`).
- `tests/unit/paxRecordStrStay.realdb.test.ts`: 6 cases through `executeTool` as the org owner, on a repo-built database. Main: 6 of 6 red. Branch: 6 of 6 green. Mutations, 6 of 6 caught: guard keyed on the guest name; unit not checked against the property; an unrecorded amount stored as 0; a guest name stored; a cancelled stay blocking; the calendar check dropped (Feb 30 then rolls over to Mar 2 and would be recorded). The first run of the last one survived because the test's check-out happened to fall on the rolled-over day, which made the stay zero nights; the case now checks out on Mar 5.

Not in this change:
- Changing a stay's status through Pax. The route for that (`PATCH /api/reservations/:id/status`) fires `reservation.checkout`; wiring Pax to an event-firing transition is a bigger ask for the desk to weigh.
- The live (a) walk with receipts, which needs staging.
- Overlap with PR 1616: both add a tool to the same two role-list lines in `server/ai/tools.ts`, so whichever merges second needs a one-line merge there.

Next: developer and subdivider record changes, then agent-investor reads.
