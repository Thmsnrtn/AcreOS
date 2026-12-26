## 2026-12-21 — A county tax list imports with both addresses, and the tax-delinquent page shows what it said

**Session:** builder lane. **Findings:** hunt-tax 3 and hunt-land 5, two halves of one import.

## What was wrong

**The page showed nothing the customer had imported.**
- A list with "$5,000 owed, 4 years, assessed $80,000, Shelby TN" read back as no amount, no years, no county, no equity, "Low" risk, score 0. The Critical and Medium filters were always empty.
- The importer wrote those facts to the lead's columns. The page read them from a JSON payload in the notes, which only a function with no live caller ever wrote. The page's own test seeded that JSON by hand, so it stayed green.
- A failed read showed "Total leads 0" and "No tax-delinquent leads found".

**The owner's address was thrown away.**
- The importer filed the parcel as the lead's mailing address, with no city or ZIP, and kept the owner's address nowhere. These leads could not be mailed. If a customer filled in the city and ZIP, the letter went to an empty lot.
- "SMITH JOHN" became a person whose first name is SMITH.
- A second import of the same list said "Successfully imported 0 leads" with no reason.

## What changed

**The import** (`POST /api/leads/import/tax-delinquent` and its dialog)
- The owner's mailing address, city, state and ZIP go in the block mail is sent to. The parcel goes in the property address. Mailing city, state and ZIP can be mapped, as one column or three. "44 Oak St, Dallas TX 75201" in one cell is split at its comma. Without a comma it is kept whole and not mailed.
- **A property address alone is never used as the mailing address.** These parcels are mostly vacant land with an owner who lives elsewhere. The lead is still imported and direct mail leaves it out. The mapping step says so before the import, and the result screen counts such leads after it.
- The parcel's state never completes an owner's address that lacks one.
- Owner names use the shared one-column rule (`ownerNameFromSingleColumn`).
- The result screen shows duplicates, owners who asked not to be contacted, and leads that cannot be mailed yet.
- An unnamed "City / State / ZIP" column belongs to the street column before it. A lone "Address" is left for the customer to map.

**The page**
- Each fact comes from the lead's column, else the old notes payload, else unknown. State, risk and equity are filtered, counted and averaged from the same row the page shows. The state filter means the parcel's state, not the owner's.
- Unknown risk and an unscored lead say so instead of "Low" and "0". Unscored leads are ordered by risk.
- A failed read is an error with a retry, and the tiles show "—".

**Where the parcel's state lives.** `leads.state` is now the owner's mailing state, as it already was for the Smart CSV import. No column holds the parcel's state and this change adds none, so it is read from the property address or from the importer's "Property State:" notes line. The rule is `shared/leads/parcelState.ts`. Three other readers use it, because they would have gone wrong for owners living in another state:
- the import's own duplicate check;
- "Make this a deal", which would have created the property in the owner's state;
- the overnight tax-sale match, which would have offered parcels that are already leads.

## Proof

- `taxDelinquentImportReachesTheList.realdb.test.ts`: 15 tests, real import route to real list route on real Postgres.
- `taxDelinquentImporterUi.test.tsx`: 13 tests on the real dialog and page. It posts exactly the rows the realdb test imports; both read `tests/fixtures/taxDelinquentCountyList.ts`.
- Mutations: 22 of 22 red, one per behaviour above, each run against both files and restored.
- Neighbours: 98 files, 1,777 tests: every test that names the tax list, the lead importers, the lead routes, parcel identity, lead-to-deal or the overnight match.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- Leads imported before this change have no owner address on file, because it was never stored. Uploading the list again does not help: those parcels are skipped as duplicates, even after the old lead is deleted (that rule is deliberate, so an opted-out owner is not re-created). Today the address has to be typed in per lead. A re-import that fills only the blank mailing fields of an existing lead would fix this and is worth a decision.
- Three other readers still take `leads.state` as the parcel's state: the county page's "Delinquent leads" tile, the mail-saturation count and territory assignment rules. For an owner living in another state they count the owner's state. The Smart CSV import has always behaved this way.
- A list with no property-state column shows the parcel's state as unknown. There is no "all these parcels are in ..." choice on import.
- The page shows the first 50 leads and has no next page.
