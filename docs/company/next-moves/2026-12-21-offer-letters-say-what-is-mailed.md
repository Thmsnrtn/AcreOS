## 2026-12-21 — Offer letters say what is mailed, and at what price; earnest money says when it is lost

### What was wrong

- **Offer letters had no text.** A customer picked leads, generated letters and
  pressed Queue. The page said "nothing is mailed". The worker tried to mail an
  empty letter, gave up, and put it back to Draft. The reason was saved and never
  shown. A letter that did have text would have been printed, mailed and charged
  for, while the page said the opposite.
- **The blind-offer letter printed the wrong price.** A $12,480 offer read
  "($12.5K)". A $1,250,000 offer read "1.3 MILLION DOLLARS ($1.25M)".
- **Earnest money never became non-refundable.** A deposit past its date read
  "Held — refundable, 7d overdue". A failed at-risk read looked like nothing was
  at risk. US evenings counted a day short. The page also claimed AcreOS customers
  had lost "$40K+" to wire fraud, which nothing supports.
- **The batch calculator.** Choosing "All statuses" hid every lead. The average
  offer counted leads that cannot be priced as $0.

### What changed

- A draft shows that it has no text, and has a "Write letter" button. It cannot be
  queued until it has text and no unfilled placeholder. The server refuses the same
  letters on send, on update and on create, using one shared rule
  (`shared/outreach/offerLetterQueue.ts`). Email-only letters are refused too:
  nothing emails them, so they would have waited in the queue for good.
- Before the click, the confirm says the letter is printed and mailed, cannot be
  called back, and who pays: the customer's own Lob account, or purchased credits
  with the price of a one-page letter. If their mail is not set up, it says that.
- A letter that came back shows the reason on its row. Letter text cannot change
  once it is queued.
- The Templates tab no longer says Pax merges templates into letters.
- The blind-offer letter prints the exact figure and the same amount in words
  (`shared/blindOfferWords.ts`).
- Earnest money past its date reads "Non-refundable", and the two filters and the
  at-risk banner agree with it. Days are calendar days. The invented loss is gone,
  and a failed at-risk read shows as an error.
- "All statuses" shows all leads. The average is over the leads that can be priced,
  and the page says how many cannot.
- Found on the way: the blind-offer wizard refused a round acreage such as 10,
  because the field only accepted 0.01, 0.11, 0.21 and so on. It also refused
  decimals in a comparable sale. Both now accept any amount.

- **The mail worker is not blocked by email-only letters.** It took the 25 oldest
  queued letters across all customers and skipped email-only ones without moving
  them, so 25 of them would have stopped everyone's offer mail. They are no longer
  claimed (`server/services/settlementRail/offerMailTransport.ts`).

### Proof

- Tests: 5 new test files (44 tests) over the real page, wizard, calculator and
  routes. With their neighbours, 41 files and 469 tests pass, including the
  database ones.
- Putting each old behaviour back turned a new test red, 18 out of 18.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

One new test runs the mail worker (`offerMailQueueIsNotBlocked.realdb`), with the
mail lane stubbed and a letter that has no recipient, so nothing can be sent. It
fails on the old claim.

### Left open

- **Founder:** should Queue mail and charge by itself, as it does today? The page
  now says so plainly. The alternative is a letter the customer prints themselves.
- One letter at a time: a batch of 20 needs the text pasted 20 times. A template
  picker, or "use this text on all selected drafts", is the natural next step.
- Email-only letters already queued stay queued; the worker no longer lets them
  hold up the mail (below), but nothing returns them to Draft.
- An extended inspection period still cannot be entered on the page. Until it can,
  an extended deposit shows as non-refundable once the original date passes.
- The pre-flight dialog says a lead with no property is priced "on default
  calculations". It is skipped.
