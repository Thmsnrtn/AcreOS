## 2026-12-21 — Earthquake and wildfire readings come from published ratings

A property's earthquake and wildfire readings always showed as "not checked", so every risk score was worked out without them. Three faults sat behind that.

**What was wrong**
- The property lookup answered in a shape nothing read. It also turned recent events into a rating: a month without a quake was "low" earthquake risk, and so was a lookup that failed.
- The FEMA National Risk Index reader asked an address the diligence code had already recorded as dead, for columns that do not exist. It called the heat-wave column "hurricane" and the coastal-flood column "riverine flood".
- The diligence report named FEMA's river-flood column. FEMA renamed that hazard to inland flooding in December 2025, and ArcGIS refuses a whole request over one unknown column, so the county ratings would come back as an error.
- The assistant's hazard lookup answered "No high-risk natural hazards identified" when nothing had been rated at all.

**What changed**
- `server/services/femaRiskIndex.ts` is the one reader of the index. It asks for every column and accepts the old or the new river-flood name.
- Earthquake risk is FEMA's rating for the county. Wildfire is the Forest Service map at the parcel, or FEMA's county rating where the map has none. "No Rating", "Not Applicable" and "Insufficient Data" are missing readings, never "low". The property screens say the rating is the county's.
- The recent-events lookup returns events only, with null and a name in `notChecked` for each source that did not answer, and fails when none did.
- The assistant names the hazards that have no rating, and reports a failed lookup when none has one.
- The public sample parcel hides its scores when either rating did not answer, as it does for flood and wetlands. The assistant's property lookup offers the two ratings in place of the old lookup.
- A diligence wildfire check that got no answer is an error, not "done". A missing composite score is no longer 0, and no longer breaks the property screen.

**Evidence**
- `tests/unit/hazardRatingsAreRatings.test.tsx` runs the real lookups against a stand-in that refuses unknown columns as ArcGIS does.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Left open**
- FEMA's service cannot be reached from the build environment, so nobody has seen a live answer. The December 2025 names come from FEMA's release note and a third party's notes on that release. Look up one property on staging to confirm.
- Properties already enriched keep "not checked" until they are enriched again.
- The support chat's description of the FEMA lookup still says "riverine flood".
- The six-page diligence PDF (`GET /api/due-diligence/:propertyId/dd-report`, which no screen calls) prints the raw reply of each environmental check.
