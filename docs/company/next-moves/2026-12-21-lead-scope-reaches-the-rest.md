## 2026-12-21 — Comments, mentions, activity, cards and digests follow the assigned-leads rule

Follows rulings 22 and 23, and the two entries of the same date: `notices-and-tickets-stay-private` and `team-messages-follow-lead-scope`. This applies the same rule to the other lists and messages a team member reads.

### What was wrong

Some team members see only the leads assigned to them. Several places did not follow that:

- Comment threads on a lead, deal or property.
- @mentions in a comment, an activity note or a team chat.
- The Activity page, the activity feed, one record's activity, the dashboard's recent activity, and Pax's answer about what the team did.
- Pax's cards and observations, recent offers, live alerts and portfolio alerts.
- The weekly digest email and the saved morning brief.

Three more were faults of paging or delivery:

- The stored alerts list was filtered after it was cut to a page, so the page could come back short.
- "What Pax did" could skip a row at the edge of a page when two were written in the same millisecond.
- A live message to one person also reached their screen in another organization they belong to.

### What changed

For a member limited to their assigned leads. Nothing changes for owners, admins, managers or anyone else who is not limited, except the paging and delivery fixes, which are for everyone.

- **Comments.** A thread on a record they may not see gives the same 404 as one that does not exist, for reading, posting and deleting.
- **Mentions.** They are not sent words about a lead they may not see, or from a conversation they are not in. In comments and chat, the author sees who was not notified. The comment or message is still posted.
- **Activity.** Every one of these lists shows what they may see, and keeps reading (up to ten reads) until the page is full. The Activity page keeps its own table of events, which an earlier version of this change had missed. "Load more" there counts what they may see, and they are not sent the organization's total.
- **Pax's cards, observations, recent offers and alerts.** The lists, the counts, the live stream and the buttons follow the rule. A card or alert about someone else's lead behaves as one that is not there.
- **Weekly digest.** Lead figures and waiting asks are counted over what they can see. Counts of campaign replies and of what Pax did cover everyone's leads, so they are left out of that person's email.
- **Morning brief.** They get today's card, counted over their own leads, and it is never saved as the organization's. Past briefs hold the whole organization's figures, so the button is not shown and the route refuses.
- **"What Pax did".** The next page starts from the exact stored time of the last row. Links from before this change still work.
- **Live messages to one person** now say which organization they are about, and only screens in that organization get them.

`server/services/noticeLeadScope.ts` is still the one place that decides. It now reads a whole page at once, so a long list does not cost one lookup of names per row.

### Proof

- `leadScopeReachesTheRest.realdb` (20 tests): real database, routes and socket server, with an owner, an admin and two limited members. Each case also reads as someone who is not limited.
- `authorIsToldWhoWasNotNotified` (6 tests): the notice to the author, and the past-briefs button.
- 31 mutations, each putting one old behaviour back, all red in the test named for it. They were run in three groups, with no two in a group aimed at the same test, on a copy of the tree.
- The Activity page's case was red before its fix. Afterwards two mutations (the page not filtered, the total sent) each turned it red.
- 295 test files that import a changed file or sweep the source: 4,243 tests, 12 failed in 5 files on that run. Eleven were fixed: two code changes to satisfy source checks, and two stand-ins. Those files then passed in a last run of 43 files, 809 tests.
- The twelfth was `reachabilityGate`: one export too many, in the change this one is built on. It was fixed there, and the gate passes at its baseline.
- Existing tests changed, each with a dated comment: two follow the new organization argument on `sendToUser`, and two now say who their caller is (someone not limited).
- Three code-quality counts went down by one each, and their baselines were lowered to match. The ghost-field check's minimum is unchanged: main lowered it to 440 while this was open.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- The purpose-ledger census does not count the comment routes' new check, because the lead read is two steps from the route. `docs/compliance/purpose-ledger-census.md` now says so.
- Follow-up checks on other places are tracked outside this file.
