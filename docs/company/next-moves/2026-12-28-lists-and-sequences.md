## 2026-12-28 — Uploading a tax list again fills blanks only, and a new lead can start a sequence

**What was wrong.**

A county list uploaded a second time skipped every owner already in the leads. If the newer list had the mailing address, acreage or taxes owed that the first one lacked, none of it arrived.

Follow-up sequences could only be started by hand. The form once offered "when a new lead is created", but nothing ever acted on it.

**What changed.** Both are founder decisions of 2026-12-28.

- A tax list uploaded again fills what is blank on a lead already there and changes nothing else, so nobody's own edits are lost. The result screen says how many leads had something filled in, and each lead's timeline says what.
- The match is the exact parcel: state, county and parcel number, on one lead only.
- A mailing address is taken only when the list names the same owner, and never mixed with a different address already on the lead. A parcel can change hands between two lists.
- Deleted leads, and owners who asked not to be contacted, are left alone.
- A sequence can be set to start for each new seller lead added one at a time: by hand on the Leads page, or by Pax. Importing a list never starts one, because a big import could otherwise start hundreds.
- Only an owner or admin can set that, as before. Once it is set, a teammate's new lead starts the sequence too, and the form says so.
- Buyers, people who may not be contacted, and leads Pax read off a web page do not start one. Every step still passes the consent and opt-out checks when it is due.
- Pax's own description of sequences says the same.

**Proof.**

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

`taxListReuploadFillsBlanks.realdb.test.ts` uploads lists through the real route: blanks filled, edits kept, a new owner, a partial address, opted-out and deleted leads, two leads on one parcel, another organization. `sequenceEnrollment.realdb.test.ts` adds leads by hand, through Pax and by list, and lists the only two places allowed to start a sequence. `membersCannotSpendMail.realdb.test.ts` now names the one route that starts them and the one place that writes an enrollment. Each of the 22 deliberate breaks made one of these tests fail.

**Left open.**

- Leads captured in Drive mode or from a field photo have no owner's name yet, so they never start a sequence. Enroll them once the owner is known.
- A sequence saved long ago as "when a new lead is created" was shown as not automatic. It now does what it says. There are no customers with one today.
- Filling blanks does not start the "lead updated" workflows.
- The general CSV import still skips owners already in the leads.
