## 2026-12-21 — Papers, mail, offers and reports follow the assigned-leads rule

Follows the entry of the same date, `lead-scope-reaches-the-rest`. This applies the same rule to the pages and actions that reach a lead through something else: a deal, a property, a note, a buyer, a document or a message.

### What was wrong

Some team members see only the leads assigned to them. A lead itself was closed to them, but several things that hang off a lead were not:

- Documents, document packages, signatures and versions, and the reports and contracts printed from a deal, property or note.
- The team inbox, text conversations, borrower messages, seller messages and the pieces of a mailing.
- Offers and offer letters, buyer qualification, due diligence, loan-to-value and portfolio reports.
- The account's activity log, and the timelines of a deal or property.
- A text or an email could be sent to someone else's lead by typing the number or address.

An audit on 2026-12-24 read the routes again and found more places of the same kind: records that reach a lead through a deal, a property or a task, and requests that name someone else's record. They are fixed here too.

One more was not about leads: the weekly digest was still emailed to a member whose membership had been switched off.

### What changed

For a member limited to their assigned leads. Nothing changes for owners, admins, managers or anyone else who is not limited, except the digest fix.

- **One record.** A document, message, offer, report or action tied to someone else's lead gives the same 404 as one that does not exist, and nothing is written. The same holds when a new or edited record names someone else's.
- **Tasks.** A task linked to someone else's lead, or to its deal or property, is not there. A task given to the person, or written by them, stays: whoever gives a person a task has told them about it.
- **AI agents.** Every record id in the request is checked, however deep it sits. A skill that runs on a whole marketing list or offer batch is refused, with the reason.
- **Lists.** They hold what the person may see, and their counts are counted over the same rows.
- **Activity log page.** It shows the entries the person may see, and whether there are more. It gives no total, because that would count what they may not see.
- **Team inbox.** Mail from someone else's lead is not listed, counted or opened, even when it was never linked to that lead. Mail from an address on no lead is still shown.
- **Contracts with an end buyer.** If the end buyer is someone else's lead, that contract is not there, and the buyer's details are not filled in on other papers.
- **Signing links.** The new "show the links again" button on a contract out for signature follows the same rule. It landed on main while this was open, and read the document without asking who was there.
- **Texts and emails.** A typed number or address that belongs to someone else's lead is refused before anything is charged or sent.
- **Figures.** Loan-to-value totals and portfolio results cover the person's own records. The skip-trace lookup file and the live-alert figures cover the whole account and cannot be narrowed, so they are refused with the reason.
- **Live alerts.** Marking alerts as read leaves alone any alert about someone else's lead.
- **Weekly digest.** It goes to active members only.

`server/services/noticeLeadScope.ts` is still the one place that decides. One repair there: an address with an apostrophe in it, like o'brien@, was not matched to its lead. `server/services/recordsForViewer.ts` asks it for a list (`linkedVisibleTo`), for one record (`mayOpenRecord`) or for the activity log; `tasksVisibleTo` and `mayRunOn` hold the two rules above. `fromLeadInScope` in `server/storage/leadScope.ts` does the same for mail inside a query.

- **Who acknowledged an alert.** The portfolio page's route now records the signed-in person, as the other alert route does. It used to take that from the request.

### Proof

- `assignedOnlyLeadRoutes.realdb` (28 tests): real database and routes. 132 reads and actions are each asked five ways: by the limited member for someone else's record, for one that does not exist and for their own, and by an owner and a member who is not limited. Twelve more edits try to move the member's own record onto someone else's, and check the stored row did not change.
- `assignedOnlyLinkedRecords` (new, 4 tests) is what would have caught the audit's findings. The earlier census starts from routes that read leads. This one starts from the 18 tables that hang off a lead, a deal, a property or a note, and finds every route that reaches one: 164 of 2,837. Each must apply the rule, be for owners, admins or outsiders, or have a written reason a database test then checks. It fails if a table stops being found.
- 42 breaks for the audit's fixes, each putting one old behaviour back. All went red, each on its own row or test. Two first runs taught something: one check was too weak to notice its break, and was sharpened.
- 107 breaks for the first version, in three runs, covering 84 of its 85 reads and actions and every other new test. All went red. The 85th, signing links, was red before its fix.
- `assignedOnlyLeadSurfaces`: the count of registered gaps was lowered to match.
- `whoDidItIsAPerson.realdb`: two new cases name somebody else in the request and check the signed-in person is recorded. Both fail with the old line put back.
- 445 test files that import a changed file or sweep the source: 6,927 tests, 99 failed in 18 files on that run. In 16 files the stand-in database had no membership to read; each now says its caller is not limited, with a dated comment. Two source checks were moved to where the code now is. Those files, the gates and the tests above then passed: 30 files, 515 tests.
- After the audit's fixes: 208 test files that name a changed file, 3,071 tests, 11 failed in 3 files. Two needed the same membership stand-in; one pinned a function as private that the route now calls. All three then passed. A last run of this branch's tests and the cheap gates: 1,145 tests, 1 failed. It asked one test here to declare its time budget, which it now does.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- Follow-up checks and questions are tracked outside this file.
