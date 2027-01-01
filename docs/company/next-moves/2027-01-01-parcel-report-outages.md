## 2027-01-01 — When a parcel source is down, the page says so

**What was wrong.**
- When FEMA, USDA or another government source could not be reached, the public parcel report said it "returned no record here". That was not known.
- The score was worked out without the missing source, and the page did not say so.
- That report was kept for 30 days, and a refresh during an outage replaced good facts already saved.
- The parcel check at `/tools/parcel-check` printed the same sentence. When the address lookup was down, it said the address could not be found.
- A report link that spelled out the state, such as `/p/texas/...`, showed a page with only its header.
- The breadcrumbs on the county and state guides named pages that do not exist.

**What changed.**
- A lookup that finds nothing now says why: the source has no record here, it could not be reached, or there is no source to ask. A missing key and a place nobody covers are not outages. The words are in `shared/parcel/lookupMiss.ts`.
- The report and the parcel check say "We couldn't reach FEMA just now. Try again later."
- The report shows no score while flood, wetlands or soil could not be reached and there is no earlier reading.
- A report with a source missing is asked again after an hour, not 30 days.
- A saved fact is never replaced by a failed lookup. The saved one stays on the page with the day it was read.
- An empty answer is no longer kept as if it were one. Reports saved before this with an unexplained gap are asked again the next time they are opened.
- When the county's own records don't answer, the page says that, not "No free data covers this parcel yet".
- Each government source now rests on its own after repeated failures, so FEMA being down does not stop USDA. Paid sources are asked no more often than before.
- House comparables, county land sales and the map's area panel tell the two apart too. A comparables lookup that got no answer offers "Try again" instead of "Connect your ATTOM data source".
- State names work in report links, and a link without a state says what is wrong with it. The guides' breadcrumbs name only real pages.

**Proof.** `parcelReportDuringAnOutage.realdb.test.ts` runs reports through an outage on a real database. `lookupSaysWhyItHasNothing.test.ts` covers a source that fails, times out, answers "none" or isn't set up, and `pagesSayWhenASourceIsDown.test.tsx` reads the drawn pages. Thirty-five deliberate breaks each fail a test. The tests around it: 2521 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Pax, lead scoring, due diligence and a few other tools ask the government sources another way. They already get "it failed", but what each one says about it was not changed here.
- Some sources word "nothing found" as an error, and those read as "couldn't reach".
- A paid source resting after three empty answers reads as "couldn't get an answer".
- County records share one rest period, so several counties failing can make another county read as not reached for a few minutes.
