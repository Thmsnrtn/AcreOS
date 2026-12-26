## 2026-12-21 — Notices about a colleague's lead, and a colleague's support ticket, stay private

Founder rulings 22 and 23, 2026-12-22, on issue #1043.

### What was wrong

- A person limited to their own assigned leads still got every workflow notice. A VA who cannot open a colleague's lead could read about it in the bell. The same person got "Pax needs your tap" by bell, live toast and email when the ask was about someone else's lead.
- Anyone in an organization could open, answer, rate, resolve or close a colleague's support ticket by its number. The Help page listed the whole team's cases to every member.
- The founder's ticket pages checked the organization and not the person.
- A few other places showed the same thing: the page listing what Pax remembers, the activity feed, "What Pax did", the dashboard's recent activity, and help articles still in draft.
- When Pax took an answer back, the ticket said "A specialist is reviewing this ticket". No people staff support.

### What changed

- `server/services/noticeLeadScope.ts` works out which leads a notice is about when it is sent, by following the stored links from a property, deal, buyer, note, payment, rent, certificate, rehab or watched parcel. A limited member is told only when every one of those leads is theirs. If the leads cannot be read, limited members are left out and everyone else is still told. If there is no lead, everyone is told.
- `notifyActiveMembersInApp` now requires the caller to say what the notice is about. The Pax ask uses the same narrowed list for the bell, the toast and the email.
- `server/services/support/ticketAccess.ts` loads a ticket or case only for the person who opened it. Everyone else, owners and admins included, gets the same 404 a missing one gets. This still holds after the opener leaves the team. The founder reads any ticket, by signed-in identity.
- The activity feed, "What Pax did" and the dashboard keep what Pax did to the account and drop the colleague's ticket number and details.
- Tickets passed on now say: "I've passed this ticket to the AcreOS team. I can't tell you when they will answer. The ticket stays open, and a reply will appear here." Other help copy that promised a support team or a person was reworded.

### Proof

- Real-database tests: `limitedMembersGetTheirOwnNotices` (30) runs the real workflow step and the real Pax ask, and checks the bell, the toast and the email. `ticketsArePrivateToTheirOpener` (24) calls the real routes as the opener, a teammate, the owner, someone from another organization, the founder's teammate and the founder.
- `ticketRoutesCheckTheOpener` (16) reads every route file, finds every route that takes a ticket or case id, and fails if one does not check the opener. Founder routes and look-alikes (loss-mitigation cases, quiet-title cases) are listed by name.
- 19 mutations, one at a time, each restored. All 19 turned a test red.
- 256 neighbouring test files on this branch: 3,594 of 3,599 tests passed on the first run. The 5 failures were two reads that did not skip deleted leads and notes (fixed), a register that needed the new reader, a renamed variable (put back), and one test that pinned the old organization-flag rule (rewritten, dated). Those files now pass.
- The same change merged onto main at `6551fd9a8` in a scratch copy: 284 files ran and 278 passed. The other 6 need a git checkout and the copy was not one. With git set up, those 6 and every other test that lists files through git passed (28 files, 503 tests).

- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- Pax itself does not follow both rules everywhere yet. Those files are another builder's.
- The list of asks waiting for a tap, and team-wide messages that are not workflow notices, were not changed. Whether they follow the assigned-leads rule is the founder's to decide.
- The dashboard's recent activity uses the same filter as the activity feed. The filter is tested on the feed and on "What Pax did", not through the dashboard address.
