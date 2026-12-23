## 2026-12-21 — A link to a record opens that record

### What was wrong
- Picking a lead, a property or a deal from search opened the whole list, not the record. So did the recent items in the palette, the inbox's "open lead" link, two buttons on the map, the tax desk's link to the property a certificate became, and Pax's suggestions. The links carried an id the page never read.
- Other links promised something and opened something else. "Send Email" and "Create Task" opened the Leads list. "View Stale Leads" opened all leads. "Negotiate" on the map went to a page that does not exist. "Compare" on Properties came straight back to Properties.
- Lot pricing opened with no parcel for every visitor. It looked for the parcel in the wrong place, and its test had been written around the mistake.
- Links in emails and from checkout pages lost what they carried: the statement email, the survey email ("Answer in one tap"), the address typed on the landing page, the way back from buying mail credits.

### What changed
- Links to a lead, a property or a deal open `/leads/:id`, `/parcels/:id`, `/deals/:id`.
- Pages now read what links send them: Leads on a phone (`?q=`, `?import=1`), valuations, enrichment, market intelligence, tax certificates by state, a deal's document packages, pricing (monthly or yearly), lot pricing, the borrower's Statements tab, sign-up email, the survey, mail credits, the founder's account connections.
- Where nothing could honour the promise, the parameter is gone and the label says what opens. "Negotiate" and "Compare" are removed.
- "Run valuation", the county market link on the parcel page and "Run AVM" on the map show only when that page is switched on for the account (`when-route-on.tsx`). Both pages are off by default, so most accounts were being sent to "not available".
- "Create Task" on a suggestion about a drop in activity opened the pipeline. It now says "Open pipeline".
- Today told customers that "scored leads convert 3× faster". Nobody measured that. It now gives only the number of leads without a score.
- `tests/unit/linkParametersAreRead.test.ts` holds the rule for every link in the client, the server and the shared code: the path is a page, not a redirect, and the page reads every parameter.

### Proof
- New: `linkParametersAreRead.test.ts` (the rule) and `linksOpenTheRecord.test.tsx` (26 tests that render the real palette and pages). Tests that pinned the old addresses now pin the new ones, each with a dated comment.
- 32 changes put a defect back one at a time (an old link in the palette, in the search service, in a server suggestion; a page's parameter renamed; and so on). Each turned at least one test red, and was undone.
- 330 test files that name a changed file were run. One failed, `todayKnowsANoteOrLeaseBook.realdb.test.ts`, for a reason of its own: it counted days in UTC. PR #1663 fixes it, and that fix is included here.
- The founder bundle still fits: 2,151 KB of 2,155 KB. Not tested by rendering: the message after connecting a founder account.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- The rule has four exceptions. Two are the Tasks widget's links, which PR #1659 fixes: delete both lines when the two meet, or the test goes red. One is the marketplace's share link (the marketplace is frozen). One is the land calculator's share link, whose own test covers it.
- A request to an outside service whose address the code builds from a variable is skipped, not checked.
- Lowering the count of `as any` by one also took `ghost-fields` one under its floor, so that floor went from 450 to 440. The assigned-leads change makes the same edit: whichever lands second measures both again.
- `client/src/hooks/usePushNotifications.ts` has no callers and names `/buyer-network`, which is not a page.
