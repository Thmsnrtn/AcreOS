## 2026-12-20 — Utility billback: both reads inside the period (ruling 1)

**Lane:** cloud. **Ruling:** desk/founder 7888612269, item 1: "the periodStart binding is REQUIRED before the screen is claimed or proven".

### The defect

`POST /api/properties/:id/utility-billback/generate` paired each pad's two latest meter reads dated on or before `periodEnd`. Nothing bound them to `periodStart`. A pad with one June read and one May read was billed for June from the May read: usage from another month, on a June statement. The mobile-home drills (2026-12-19) and #1507 recorded this as a residual, and the Pax voice told operators to check it themselves.

### The cure

- **`pairPeriodReads`** in `shared/rental/utilityBillback.ts` is the one place reads are paired:
  - both reads must be dated inside `[periodStart, periodEnd]`, inclusive;
  - the opening read is the OLDEST in the window and the closing read the NEWEST. With three reads, the whole period is billed, not just the last stretch;
  - every read in the window must be at least the one before it, so a rollback partway through the period refuses;
  - with fewer than two reads in the window, the pad is refused by name, with the count. A read from outside the period is never used.
- **The engine** refuses a pad with the helper's exact reason (`readsRefusedReason`). Vacant pads are still neither billed nor refused.
- **The route** bounds the query on both sides (`gte` + `lte`), and the helper applies the window again, so the rule holds even if the query is loosened.
- **The Pax voice** states the rule instead of asking the operator to check it.
- **The `shared/business-types.ts` comment** records the ruling.

### Tests rewritten, not deleted

- `mobileHomeSupportDrills.test.ts`:
  - drill 1 billed Lot 1 from a May opening read. Its reads are now inside June, and a new case proves the May shape is refused;
  - drill 4's rollback reads are inside June, and its message pin follows the new wording.
- `personas.test.ts`: the read-period caveat pin became the rule pin. It also asserts the voice never says "on or before the period end" again.

### Proof

- New `tests/unit/utilityBillbackReadsInPeriod.test.ts`, 17 tests:
  - helper semantics and boundaries;
  - engine adoption;
  - POPULATION: every `.from(meterReads)` in server code is listed with its purpose and count, with no raw SQL reader elsewhere, and every file that names `computeUtilityBillback` must call `pairPeriodReads`.
- `utilityBillbackRoutes.test.ts`, 2 new tests:
  - every meter-read lookup binds `read_on >=` and `<=` to the period;
  - an out-of-window row is still not used.
- **10 of 10 mutations red.** B9 (a second billing caller through an aliased import) was green at first. The caller predicate now matches files that NAME the engine, not just call sites.

### Not done

- Provenance beyond the read dates: the statement does not yet print which two reads it used. `pairPeriodReads` returns the dates, so a later slice can render them.
- No client change. The dialog copy ("a pad with no usable meter reads is left out and named") stays true.
