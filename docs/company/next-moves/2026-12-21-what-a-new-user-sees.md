## 2026-12-21 — What a new user sees: eight findings from a walk of staging

### What was wrong

1. After switching organization, the header kept the first organization's name.
   The server route that lists organizations never said which one was active, so
   the menu guessed the first.
2. Today's decision queue listed AcreOS's own alerts beside the customer's:
   a stalled Stripe setup with a raw account ID, and a $0.00 credit balance.
3. In dark mode a pale-green glow sat behind the page headings. It came from the
   shared page background, whose brand colour is pale in dark mode.
4. On a phone the map ran under the bottom bar. A drag there pans the map, so
   the covered part was hard to reach.
5. "Slow down, you're moving too fast" appeared for opening pages.
6. `/subdivisions` returns 404. Nothing in the product links to it.
7. The sample parcel showed a list of failed lookups and many "Unknown" rows.
8. The Pax page shows founder tools. Only the founder sees them, but one server
   route behind them answered any signed-in customer.

### What changed

1. The route says which organization is active, and the menu names it at once.
   If it is not known, the menu says "Select organization".
2. Only alert types on the customer list reach the queue. An unfinished Stripe
   setup and a run-down purchased credit balance are written in plain words, with
   a link to the right settings tab. No IDs. A daily alert shows once, not once
   per day. The customer list is copied from the ops-alerts branch.
3. Dark mode has no glow behind headings. Light mode is unchanged.
4. On phones the map ends at the bottom bar when there are parcels on it.
5. A page read that is rate limited waits and tries again quietly, up to three
   times. A refused action still says it did not go through, in neutral words.
   Server limits are unchanged.
6. No change. Lots are under Properties, Map and the parcel's Subdivision tab.
7. The sample shows what came back, and one line says how many sources did not
   answer. If none did, it says so and offers a retry. Real parcels still show
   every failure. Wetlands with no answer now reads "Unknown", not "No".
8. `GET /api/agents/status` is founder-only. The page needed no change.

Found while checking the eight in a browser, and fixed here: decision cards on
Today printed their hidden "View" and "Snooze" swipe labels through the text.
The `acr-render-rescue` rule in `index.css` forces anything stuck at opacity 0
visible after 1.6 seconds; those two layers rest there on purpose and are now
marked `data-rests-hidden`, which the rule skips.

### Switching organizations checks the page's token

`POST /api/auth/switch-organization` is registered before the app-wide CSRF
check, so it never had one. The switch still required a signed-in member of the
organization. The route now carries the check itself, and a test sends the
request without the token and is refused.

### Proof

- New tests: `orgSwitcherNamesTheActiveOrg.realdb` (2),
  `orgSwitcherShowsTheActiveOrg` (2), `todayQueueIsWrittenForTheCustomer.realdb`
  (4), `throttledReadsStayQuiet` (6), `sampleParcelShowsOnlyAnswers` (3),
  `headingsAndMapStayClear` (2), `paxPageHidesFounderTools` (2),
  `agentStatusIsFounderOnly` (2), `swipeLabelsRestHidden` (1, red with the fix undone).
- Neighbour tests: 105 files, 1,543 tests passed. After later small edits, the
  files those edits touch were run again and passed.
- 19 mutations, each putting one old behaviour back, all turned a test red.
- Rendered in a browser from the built app with made-up API answers: dark
  subtitle contrast at 1366px went from 7.89 to 8.80, title from 12.84 to 14.52.
  At 540 by 900 the map's lower edge went from 1067px to 828px; the bar starts
  at 827px.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- On a 667px-tall phone with the early-access strip showing, 18px of the map is
  still under the bar.
- For real parcels the server still scores risk when some lookups failed.
