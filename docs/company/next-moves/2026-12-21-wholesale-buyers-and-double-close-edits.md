## 2026-12-21 — A wholesaler can add cash buyers and match them, and can correct a double-close

## What was wrong

**Cash buyers.** The Buyer blasts page emails only buyers matched to a property, but no screen could add a buyer or run the match. Every blast reached nobody. Three more faults would have shown as soon as buyers existed:

- The Buyer column on a sent blast was always blank.
- "Blast sent" gave the number attempted, even when some sends failed.
- Buyer List Health called every buyer "stale", because nothing recorded a contact.

**Double-close.** A record could not be changed after it was created, apart from its status. It could never hold its property, dates, title companies or funder rate. With no funder fee entered, the net was shown as if the fee were $0. Moving only the status also reset the recorded reason to "Operator choice".

## What changed

**Buyer blasts page (no new navigation)**

- "Your cash buyers": add a buyer as a new person or from a lead already on file, with states, counties, price, acreage and whether they pay cash. Edit it later. Each row shows last contact as a date or "unknown", and why a blast can't reach that buyer (no email, opted out, inactive).
- "Find matches for this property" scores the active buyers and opens a blast on that property. The page says matching uses no AI, no credits and no paid data, and that a workflow started by a buyer match, if the customer turned one on, can email the buyer.
- A blast reports how many were sent and how many failed. The blast page names each buyer and gives each failure's reason.
- Changing the property, score or filter after a preview turns Send off until it is previewed again.
- A blast that really went out records last contact on the buyers it reached. No recorded contact is "unknown", never "stale".
- One email address gets one email per blast, even when it is on file twice.
- Consent rules, opt-outs and the weekly cap are unchanged.

**Double-close**

- One form creates and edits a record: property, both sides' dates and title companies, and the funder's name, fee and rate.
- With no fee recorded the figure is labelled "before funder fee". A recorded 0 means there was no funder.
- The property must belong to the organization, on create and on edit.
- Dates show the day that was typed, in any time zone.
- This is record-keeping only: no contract text and no signing.

**Routes:** `GET /api/buyer-profiles` and `PATCH /api/buyer-profiles/:id` are new, in the existing buyer-blast route file, for owners and admins. `POST /api/ai/buyer-matching/profile` also takes `targetStates`. `GET /api/double-close/:id` returns the net as unknown until a fee is recorded, plus the figure before the fee.

- **A county counts only in a state the buyer named.** The matcher compared county names alone, so a "Washington" county preference scored full marks in every state and put the wrong buyers on a blast. A buy box with counties and no states still matches by name. The realdb test covers it, and fails on the old rule.

## Proof

- Five new test files, 33 tests. Two run the real routes on a real database (`wholesaleBuyerList.realdb`, `doubleCloseEdit.realdb`). Three render the real page, dialogs and dashboard tile (`wholesaleBuyersOnBlastPage`, `doubleCloseEditForm`, `buyerListHealthTile`). No test sends mail: the transport is stubbed.
- With every neighbouring test that names buyers, blasts, double-close or the wholesaler dashboard: 83 files, 1,201 tests, all passing.
- 19 mutations, each putting one old behaviour back: all 19 turned a test red, then were restored.
- Two baselines went down: the `as any` count 883 to 881, and the double-close route left the list of update schemas that reset defaults.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- The matcher itself does not stop one lead having two buyer profiles. The page refuses a second one, and a blast sends once per address.
- A deactivated buyer cannot be made active again from any screen.
- A blast's property still shows as a number in the blast list.
- Last contact is recorded by blasts only. A logged reply, a call or a one-off email does not update it.
