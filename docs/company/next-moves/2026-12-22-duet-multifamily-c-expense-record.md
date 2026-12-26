## 2026-12-22 — Duet parked lane: Pax records a property's operating expense

Ledger item targeted: multifamily (c) Pax wiring, the record-change half named in the bar scorecard ("needs an operating-expense record tool"). No status claim; the desk grades.

Why: the multifamily loop's measured NOI is built from the `property_expenses` ledger. Pax could read a property's T-12 (`get_property_performance`) but could not record the spend that feeds it; only the expenses tab could.

Done:
- `record_property_expense` (`server/ai/buyHoldTools.ts` `paxRecordPropertyExpense`, case and definition in `server/ai/tools.ts`): the same write as `POST /api/properties/:id/expenses`, under the same rules. The property must be this org's; a named unit must be this org's and on that property; the category is one of `PROPERTY_EXPENSE_CATEGORIES`; `isOperating` is derived from the category and never taken from the caller; `incurred_on` must be a real calendar day. Records money already spent; pays, holds and charges nothing.
- Registered like `record_rent_payment`: underwriting and documents role lists, app intents (door finance, scope financial_write), pax-controls record class, a capability row (receipt "own"), the regenerated capability inventory doc, and a `write-pinned-absent` resolver disposition (writes get no support twin). It leaves one "What Pax did" receipt; `paxReceiptsAreComplete.test.ts` has its fixture.
- No approval-replay executor is involved, so the still-fenced `server/services/agentActionExecutors.ts` was not needed.
- `tests/unit/paxRecordPropertyExpense.realdb.test.ts`: 5 cases through `executeTool` as the org owner (so the permission gate is exercised), on a repo-built database. Main: 5 of 5 red. Branch: 5 of 5 green. Mutations, 5 of 5 caught: caller sets the operating flag; property lookup not org-scoped; a unit on another building accepted; calendar check dropped (Feb 30); receipt mislabelled.

Not in this change:
- Edit and delete of an expense through Pax. Neither is named in the scorecard gap; an edit or delete of money records is a bigger ask for the desk to weigh.
- The live (a) walk with receipts, which needs staging.

Next: short-term rental (c) record path, then developer and subdivider record changes, then agent-investor reads.
