## 2026-12-21 — Tax certificates: redeemed ones stop earning, notices can be addressed, and typing mistakes can be fixed

**What was wrong**

- A certificate the owner had paid off kept earning interest on the redemption
  clock and was shown as overdue. A Tennessee certificate bought for $5,000 and
  redeemed on 2026-06-01 showed $5,635.73 and "22 overdue" in December.
- If the customer marked one redeemed and left the amount blank, AcreOS filled
  in its own calculation, which then read as money the county had paid.
- There was nowhere to enter the owner's mailing address, so the certified-mail
  notice always refused with "complete the address".
- When the customer typed the county's payoff figure, the notice ignored it if
  AcreOS had a figure of its own. AcreOS's figure left out later taxes the
  customer had recorded and did not say so. The field's label was wrong about
  when it was used.
- A later-tax payment typed wrongly could not be corrected.

**What changed**

- Only an active certificate earns interest or counts days. A redeemed one shows
  the day and the amount the county paid, or "amount not recorded". One
  computation (`server/services/tax/certificateStanding.ts`) now serves the
  list, the detail, the payoff calculator, the position record, the clock, the
  notice and Pax.
- A blank redeemed amount stays blank.
- The owner's address can be typed when adding a certificate, or added later from
  the notice. The refused notice has a button that opens the form. An address
  must be complete or left out. Saving an address mails nothing.
- The county's figure, when typed, is the one on the notice, labelled as the
  county's, with its date if given. Otherwise the notice says how much of later
  taxes AcreOS's figure leaves out. No statutory wording changed.
- "Correct" on a later-tax payment adds one linked entry that takes it off. The
  payment stays on the record, struck through, with the reason. The total, the
  property's costs and the notice all follow. No migration.

**Proof**

- `tests/unit/taxCertificateCorrections.realdb.test.tsx`: the real page on the
  real routes and a real database, with the Tennessee and Iowa examples.
  18 tests.
- Ten mutations, each putting one old behaviour back (interest after
  redemption, a filled-in amount, no address on the form, AcreOS's
  figure beating the county's, unnamed later taxes, a second correction, no
  lock, property costs ignoring corrections): each turned that file red and was
  restored.
- Every test that names a changed file: 105 files, 1,537 passed, `purposeLedgerCensus` included.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Left open**

- An imported file still carries no owner's address; it is typed on the
  certificate before a notice is mailed. Letting the import carry one makes its
  two routes places that handle a person's address with no recorded purpose,
  which `purposeLedgerCensus` counts and only allows to shrink.
- Certificates marked redeemed before this change with the amount left blank
  still hold AcreOS's calculated figure. Nothing on the record tells them apart;
  the customer can correct or clear the amount from "Update status".
- Later taxes are named on the notice, not added to the figure: whether they are
  repaid, and with what interest, is the county's rule.
- A second notice for the same certificate on the same day is not mailed again
  (unchanged). If the first went out with AcreOS's figure, sending again that
  day with the county's figure mails nothing new, yet the record of that second
  attempt carries the county's figure. Wait until the next day.
- Pax can record a later-tax payment but cannot correct one.
- The statutory wording of the notice still waits for a lawyer.
