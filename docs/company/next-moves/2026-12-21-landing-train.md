## 2026-12-21 — Landing train: 29 green PRs composed on one branch

**Seat:** cloud lane. This PR adds no code of its own. It exists so the desk can land 29 finished PRs from one proof.

### What is in it

Each member is merged whole, as a merge commit of its exact head, onto main `daf962d46`. A member's own diff and audit are unchanged.

| PR | Head | Title |
|---|---|---|
| #1602 | `f622b1929` | Patch plist and parse5 so main's npm audit passes, with nothing accepted |
| #1561 | `79e9a3aa5` | Caught-error census reads sendError / sendErrorWithFields |
| #1570 | `0581d7059` | Pax reads user preferences through one reader (RW-P2 M-2) |
| #1598 | `45993bed1` | The Pipeline header counts every lead and every deal by the shared vocabulary |
| #1599 | `5da585719` | Founder chat: a refused sealed paste answers with authored copy, not the provider's text |
| #1600 | `445896cc4` | The phone's lead view links to the offer-approval queue (ruling 6) |
| #1601 | `925257801` | Email and SMS campaign sends count what they sent |
| #1553 | `cff5f84ef` | Note aging: the "90+ days" bucket means past 90 again |
| #1555 | `c4c9dc1a5` | Docs: the launch checklist describes the Sentry button, the paging probe and the readiness page |
| #1556 | `1788f6c98` | Founder Controls: outside-the-app watchdog list served as data (bundle slice 2, option B) |
| #1557 | `2fcbd4b4a` | Map door: the three note strips read the whole book (DEFECT-0171 client residue) |
| #1558 | `0003bfaee` | Note figures read the open notes (founder ruling 5 residue) |
| #1563 | `fdaa18df3` | fix(rentals): the deposit disposition letter carries the document legend (B-G4) |
| #1571 | `be2db2149` | Deleting a standing assignment withdraws its pending asks (RW-P3 slice 1) |
| #1572 | `acfd75bcd` | Wholesale W-2 register line cites the state-rule gate and says the rules are preliminary |
| #1574 | `5b90bda44` | Seller intent's hot leads are the org's, and its tiles count what the predictor writes |
| #1575 | `fd07f1384` | The Note acquisition pipeline counts each stage over the whole book |
| #1577 | `c653e5a72` | The inbox's Starred view reads the whole mailbox |
| #1578 | `774f4b34f` | Portfolio alerts are counted over every open alert |
| #1579 | `2a8e4f6d9` | Lead dedupe counts every duplicate cluster |
| #1580 | `202d1053b` | Deal analytics leave deleted deals out |
| #1584 | `8acf78b94` | Sample-book markers are a leaf: "not the sample book" never reads LIKE 'undefined%' |
| #1585 | `9ddebd26d` | Properties and deals are deleted by status: 27 reads stop trusting a deleted_at nothing writes |
| #1587 | `1d9b73f29` | A deleted lot leaves the subdivision tools: allocation, pro forma, pricing grid, realize-COGS |
| #1588 | `7a5171c00` | Deleted parcels leave the EDDM mailing map, and deleted parcels and deals leave the profile Pax reads |
| #1595 | `0f39a222c` | Remediation map: paid-lookup refunds are automatic; dead mailboxes are recorded |
| #1415 | `a50166cf5` | Ledger POST /api/leads/merge; census reads through the storage facade (founder ruling 1(c)) |
| #1573 | `3518cefa4` | fix(leads): the quality distribution and both list headings count the whole book |
| #1523 | `740025c69` | test(providers): a paid lookup that did not answer debits nothing |

### Resolved by hand

Two documentation conflicts, both keeping both sides:

- `docs/audits/defect-registry.md` (#1573 with #1557): two separate progress notes under DEFECT-0171.
- `docs/support/autonomous-remediation-map.md` (#1523 with #1595): one table row. #1595's fuller text is kept, and #1523's `failedPaidLookupDebitsNothing` pin is added to it.

### Left out, on purpose

- #1603: held for the founder.
- #1560: conflicts with main and waits on #1561.
- #1564: superseded by #1593.
- #1566: its walk needs a re-run by the desk.
- Everything that is not this lane's.

### Proof

- `npm run check` on the composed tree: rc 0, so every ratchet holds with all members in.
- The full test suite is CI's on this head. It has not been run locally on the composed tree.

### Left open

- If a member is pulled, rebuild the branch without it. Do not revert it here.
- After this lands, the member PRs close as merged through their own commits.
