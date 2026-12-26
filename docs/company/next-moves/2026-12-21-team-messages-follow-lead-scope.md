## 2026-12-21 — The list of asks and team-wide messages follow the assigned-leads rule

Follows rulings 22 and 23 on issue #1043, which covered notices and tickets. These two places were the follow-up. The founder's standing instruction was to proceed with the recommended option, and he was told.

### What was wrong

- "Needs you", the list of things Pax wants a tap on, was the same for everyone. A person limited to their own assigned leads could read, count, approve, decline or edit an ask about a colleague's lead, or one that came out of a colleague's support ticket.
- Some live messages went to everyone in the organization with the details in them: a comment on a lead, a team chat message, an event from the background bus, and the alerts made from it.
- Pushes and bell rows about a borrower's message or dispute, and stored alerts about a lead, also went to everyone.

### What changed

- `server/services/noticeLeadScope.ts` is still the one place that works out which leads something is about. It now also reads an ask, an event, a receipt or a stored alert: the records and addresses it names, and any lead named in its text. If it names a lead that cannot be found, it is left out for limited members and shown to everyone else.
- For a limited member the list, its count, the Controls page, the morning brief and "What Pax did" all use that answer. Approving, declining or editing an ask they cannot see gets the same 404 as one that does not exist. An ask cannot be edited into one about someone else's lead.
- The live count sends the number to people who see everything. A limited member is told to read their own.
- `server/services/orgBroadcast.ts` sends a live message about a record and skips the limited members who may not see it. Pushes must now say what they are about, and follow the same rule. A team chat message goes only to the people in that conversation.
- Stored alerts about a colleague's lead are not listed for a limited member, who cannot dismiss or resolve them either.
- A note that is linked to no lead follows no lead rule. Nothing changes for owners, admins, managers and anyone else who is not limited.

### Proof

- `teamMessagesFollowLeadScope.realdb` (28 tests) uses the real database, the real routes and the real socket server, with an owner and two limited members.
- `orgWideSendsAreClassed` (23 tests) parses every server file and finds every message or push sent to a whole organization. Each is either held to the rule, or listed as carrying no lead detail with the reason and the exact payload that was read. A new send, or a new field in a listed one, fails until it is classed. It has a floor on how many it finds, and 19 small examples check that each way of writing a send is recognised.
- 36 mutations, one at a time, each restored. 35 turned a test red the first time. The one that stayed green (what a payment dispute is about) showed that the source test did not read a subject held in a constant and that no database test covered disputes. Both were added, and it now turns them red.
- 230 neighbouring test files, 3,435 tests, all pass. Ten existing test files were touched: stand-ins gained an empty member list, the borrower-message wiring test now follows the shared writer (dated), and the lead-route register recognises the new helper.

- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- Nothing in the two places this entry covers. Follow-up checks are tracked outside this file.
