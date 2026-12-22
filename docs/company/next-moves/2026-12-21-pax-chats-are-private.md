## 2026-12-21 — Pax chats are private to the person who had them, and "assigned leads only" holds everywhere leads are listed

## What was wrong

**1. Anyone on a team could read everyone else's Pax chats.** The chat list, a chat, its export, search, rename and delete were limited to the organization, not to the person. A VA could open the owner's chat, with the finance and tenant answers Pax had given the owner.

**2. "Only see assigned leads" stopped at the leads page.** An owner can limit a VA or a team member to the leads assigned to them. The lead list obeyed. These did not:
- **Pax.** Asked for "all leads", it returned the whole account with phone numbers, and it would change any lead by its number.
- **The rest of the app.** Search, aging leads, duplicate groups, and the two texting-consent lists (no consent, opted out) returned every lead.

## What changed

**Pax chats**
- List, open, continue, export, search, rename, rate and delete all take the organization and the signed-in person. Owners get only their own chats too.
- Someone else's chat number gets the same answer as a number that does not exist. Continuing one starts a new chat, as an unknown number already did.
- A scheduled prompt's answer goes only to the person who scheduled it. The team still sees that the prompt exists, when it runs and whether it worked.
- What Pax learns from a chat is now remembered for that person. Before, it was stored for the whole organization, so a line from one private chat could reach a teammate's Pax.
- Every place in the server that reads the two chat tables is listed in `tests/unit/paxConversationReaders.test.ts` with who sees the text. A new one fails the test until it is listed.

**Assigned leads only**
- One rule decides (`server/utils/assignedLeadScope.ts`, from the permission the leads page already used). Pax and the REST routes both call it.
- **Pax:** the check is in the code that runs every tool, before a request is parked for approval and again when it is approved. It is not an instruction to the model. All 123 tools are classed in `server/ai/paxLeadScope.ts`. A lead that is not theirs gets the "no such lead" answer. Lists and counts cover their leads, and the answer says so. A text or email to a raw address that belongs only to someone else's lead is refused. A tool nobody has classed is refused for a limited person.
- **REST:** the five routes above are limited. So are the other lead lists and counts found on the way: dashboard counts, deleted leads, insights, Today, recent items, the duplicate checks, the mail audience, the tax-delinquent list, campaign overlap, bulk lead scores, hot leads, field visits, the deal coach, skip-trace batches and counts, and Pax's suggestions.
- **Writes that name a lead in the request body** (score, merge, send, enrich, offer letters) are refused for a lead that is not theirs. Before, only a lead number in the address was checked.
- The older VA helper (`/api/va/agents/:type/task`) ran tools as nobody, which skipped every limit. It now runs as the person who asked. Its action list and approvals follow the same rule.
- The written briefings cover the whole account and are stored once for everyone. A limited person is told that, and does not get the figures.

**Chosen defaults (the founder can change either)**
- A chat is private to its person, for owners too.
- A limited person is limited through Pax, for reading and for every change.

## Old chats with no person on them

The database requires a person on every chat, so none is blank. Some carry a placeholder instead: `pax_subagent` (a helper Pax started) or `unknown`. No signed-in person has those names, so no customer can open them. AcreOS's founder-only safety and quality checks still read them, as they read all chats, and deleting the organization removes them. They were not shown to everyone, because there is no record of whose they were.

## Proof

- **New tests: 59 in five files, all passing.** Three run against a real database: `paxChatsArePrivate` (14), `paxAssignedOnlyLeads` (11) and `assignedOnlyLeadRoutes` (11, through the real route list, opening every lead-reading GET route as a VA). `paxConversationReaders` (14) and `assignedOnlyLeadSurfaces` (9) are the lists a new chat reader, Pax tool or lead route has to join.
- **29 mutations, all red, each restored.** Each put one old behaviour back:
  - Chats (8): the person check off list and search, open and export, rename, rate, delete; a scheduled answer shown to the team, in the list and in the run history; memory saved for no one in particular.
  - Pax (5): the tool check off, the lead-number refusal off, the lead list not limited, note borrowers not limited, the older VA helper acting as nobody.
  - REST (10): search, aging, duplicate groups, no consent, opted out, deleted leads, skip-trace counts, the lead number in a request body, VA helper actions, the briefing.
  - The lists themselves (6): two unlisted chat readers, a tool missing from the table, a lead tool classed as reaching none, a route that drops the rule, a route nobody classed.
- **Neighbour tests:** 537 files, 7,594 passed, 23 skipped, 3 failed. The 3 failures and the 23 skips were time limits on a busy machine (`reachabilityGate`, `expansionLadder`). Both files passed when run alone (69 of 69).
- Typecheck of every changed source file: no errors. `lint:org-fetch`, `lint:ratchets` and `lint:reachability` pass. The `: any` count went from 1207 to 1206 and is locked in.
- Limit: a route that calls the shared rule and then ignores the answer is caught only by the database tests, not by the list.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- **Support chat.** The lead tools in `server/ai/supportAgent.ts` still read the whole account for a limited person. That file was off limits for this change. The readers it calls already take the limit as a last argument: pass `await assignedLeadScopeForUser(org, userId)`, and check a lead number with `leadIdsInScope`.
- **Pages that name a seller or borrower through a deal, a note or a property** (contract preview, deed, closing papers, property report, reminders, buyer matching and similar) are not limited. They are the 34 `open` rows in `tests/helpers/leadRoutePopulation.ts`; that number may only go down.
- **The team inbox, offers and seller messages** still show every lead's messages to a limited person on REST. Pax now leaves other people's out of its inbox answer, so Pax is stricter than the inbox page.
- `POST /api/sms/send` to a typed phone number, with no lead named, is not checked against whose lead it is. Pax does check.
- An **admin** with the switch on is limited on lists and in Pax, but the exports, imports and campaign sends their role allows still cover the whole account.
- **What Pax learned before this change** is still stored for the organization with no name on it, and is still read for the whole team.
- A privacy export lists a person's chats but not the messages inside them (as before).
- A lead a limited person adds is not assigned to them unless an assignment rule does it, so they cannot see it afterwards (as before).

**Founder decisions**
1. Should an owner be able to read the team's Pax chats? Default: no.
2. Should a limited person see the team inbox, and the deal and note documents that name other people's leads? Today they do.
3. Clear the old organization-wide memories taken from chats, or keep them? Today they are kept.
