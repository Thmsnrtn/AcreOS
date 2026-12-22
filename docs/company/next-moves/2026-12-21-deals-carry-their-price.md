## 2026-12-21 — Deals carry their price, replies reach the lead, and a picked day stays that day

### What was wrong

- Closing a deal saved the stage and nothing else. No screen could enter the
  agreed price, so Closed value read $0, profit had no cost to subtract, and
  the bought property never learned what it cost or when it was bought.
- The Deals header still counted deleted deals.
- A reply from the Inbox went out with no way back to the lead, was not kept on
  the lead's thread, took any lead number from anyone, and when the send was
  refused it said only "try again".
- Any email or text from a seller moved the lead to "responded", even one
  already under contract or closed.
- Task due dates and closing dates showed a day early in the US, and a task
  slid back a day each time it was opened and saved. After about 6 pm Central,
  a task due today counted as overdue.
- The ROI tab on a sale used the sale price as what the land cost.
- Pax said "updated successfully" for a deal that does not exist, and replaced
  the customer's notes when it added one.

### What changed

- Moving a deal to Accepted or Closed (deal page, board, bulk, phone swipe)
  asks for the agreed price and, for Closed, the closing date. They start from
  the offer and the customer's own today. Neither is required.
- Offer, agreed price, closing date, closing costs and title company can be
  edited on the deal's Details tab. A refused save keeps what was typed.
- Closed value on Deals, Pipeline and Map says how many closed deals have no
  price, instead of adding them as $0 in silence.
- When an acquisition closes, or a closed one is given its price later, a
  blank purchase price or date on the property is filled from the deal. The
  offer is never used as the price, and a figure already there is never
  changed.
- Deleted deals are out of the Deals header.
- An Inbox reply carries the lead's reply-to address and is stored on the
  lead's thread. The lead must be in the organization, and a member limited to
  assigned leads can reply only to theirs. A deleted lead cannot be replied to
  from here. A refused send shows the reason. It
  still goes out only on the customer's own connected email.
- An inbound email or text moves a lead to "responded" only where the shared
  stage table allows it. The message is kept either way.
- Due dates and closing dates read as the day that was picked. "Today" and
  "overdue" on Today, the task summary, Pax's nudges and automations use the
  organization's own time zone.
- The ROI tab on a sale takes the cost from the property and the sale price
  from the deal, and says so when no cost is recorded.
- Pax refuses to update a deal that is missing or deleted, and adds notes after
  the customer's own.

### Proof

- 5 new test files, 75 tests: the rendered deal page, board, bulk move, phone
  swipe, ROI tab, Tasks page and Inbox with the clock and time zone set to a US
  evening; and the real routes and repository against a real database. The
  email sender is the one replaced piece, so nothing here can send.
- 26 mutations, one old behaviour put back at a time. Every one turned its test
  red, and the code was restored.
- 214 neighbouring test files were run. Four failed on this change and led to
  fixes: the Inbox route now reads only who a lead is assigned to, the new
  dialog and tile use words that fit every persona, the bulk move's body is a
  checked object, and one totals test gained the new "no price" count.
- The repo-wide checks that read the whole tree (323 files) were run in
  parts. They found two more, both fixed: the property update now names the
  organization in the statement itself, and a test clean-up named its tables
  through a variable. The failing files were rerun and pass.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- **Founder's to decide:** whether a price is required to close a deal. Today
  it is asked for and can be skipped.
- **Founder's to change:** filling a property's blank purchase price and date
  from the closed deal is a default chosen here. Correcting the deal's price
  later does not change a property price that is already filled.
- The command palette's stage move still sends the stage alone. Nothing asks
  for a price there.
- Picking several deals at once is only possible at phone width; the desktop
  board has no checkboxes. That was so before.
- The Overdue, Today and This week tabs on Tasks all list every task: the
  server ignores those filters.
- A bulk close records no commission. That was so before.
- Finance dates and the property page's purchase date are fixed in other open
  builds, so they were left alone here.

### Closing checks, archived email and unpriced lots

This part was built separately and joined here, because both parts change what
happens when a deal is closed. Joined, "Close with these open" asks for the
agreed price and closing date first, and one request saves the price, the date,
the close and the record of what was open. If the server refuses a close from
the board, the swipe or the deal page, the reason it gives is what is shown.

#### What was wrong

- A deal could be closed with a required closing item still open, such as "confirm the wire by phone". Only the deal page checked. Dragging the card on the board, swiping it on a phone, a bulk move, a workflow, an agent action, a call transcript and Pax all skipped the check.
- The archive dialog on an email said it could be brought back. Nothing in the app could bring it back.
- A lot marked sold with no price was counted as unsold in some subdivision totals and as $0 in others.
- The Pax page counted trial tokens and said "This action will use 1 token". A chat message never uses one.
- Some links pointed at an address we had not confirmed.
- The customer-surface monitor job had no time limit.

#### What changed

- One function, `dealsBlockedFromClosing` in `server/storage/dealRepo.ts`, decides whether a deal may close. It runs inside the two repository functions that write a deal's stage, so every path passes it. The refusal names what is missing and where to finish it. A bulk close with one blocked deal moves none of them.
- The board and the swipe show that refusal, and the card goes back to where it was. `POST /api/bulk/deals/update` used to answer a refused deal write with a 500. It now gives the reason.
- The deal page has an honest way through. It lists every open item, critical ones first, and offers "Close with these open" or "Go back". The items stay unticked. The audit log and the deal's timeline record who closed it and what was open, written in the same transaction as the close: no record, no close. Entering escrow can add about 30 items by itself, and a buyer closing without a title company cannot truthfully tick them all.
- Only that button can do this. The board, swipe, bulk moves, workflows, agent actions, call transcripts and Pax cannot. Viewers are refused, and the interest-rate limit still applies.
- An archived email has a Restore button, in the list and when open (`POST /api/inbox/:id/unarchive`). The dialog names that button.
- A sold lot counts as sold. A missing price reads "Not recorded", and figures that need the price are left blank.
- The token lines are gone from the Pax page.
- The site's own address comes from one place (`publicSiteUrl` and `publicSiteHosts`): the configured one, else acreos.io. The help page shows the same support address as every other screen.
- The monitor job stops after 45 minutes. Three files lost imports they did not use.

#### Proof

- Eight new test files. `closingGateHoldsEveryClose.realdb.test.ts` drives nine ways of closing a deal on Postgres, and what a close with items open records. `dealPageClosesWithItemsOpen.test.tsx` drives the dialog on the real deal page. `closingGateWriters.test.ts` reads every server file and fails if a new writer of the deals table skips the gate.
- 153 related test files ran: 2,512 tests passed and 2 failed. Both failures were source gates that caught this change. Both were fixed in the code, and no baseline was raised.
- Thirty-three mutations were tried, at least one for each behaviour change, and each turned a test red. One stayed green at first (the card not going back), because the page's re-read hid it. The test now holds that re-read back.
- `dealWriteConflictsAnswer409.test.ts` only looked at routes starting with `/api/`, so it missed the bulk route. It now reads them all.
- After the close-with-items-open change, 59 related files ran again: 1,048 passed, 0 failed, 1 skipped.
- The time limit and the unused imports have no test of their own.

#### Left open

- Pax does not close a blocked deal, but it says "that action did not finish" instead of naming the items. The fix is a few lines in `server/ai/tools.ts`, which another change held.
- Only closing is checked everywhere. Moving into an earlier stage with items open is still checked only on the deal page.
- No screen can spend a trial token. Whether to keep them is a founder decision.
- Nobody has checked that the support mailbox receives mail.
