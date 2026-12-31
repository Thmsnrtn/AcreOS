## 2026-12-31 — A wrong tenant, a repeated property file and a deleted custom field can be dealt with

**What was wrong.**

Small records a customer keeps had no way to be put right, or were lost too
easily.

- A lead routing rule that takes turns has no location. It was stored that way,
  and then refused when it was saved or moved.
- The boxes for states, counties and payment methods took out each comma and
  space as it was typed, so "TX, FL" became "TXFL".
- A tenant could be added but never edited. The wrong person attached to a lease
  could not be taken off, and after a reload the page no longer said who was on it.
- The New lease form kept the last lease's property, dates and rent.
- A unit's bedrooms, size or asking rent could not be cleared. The box was
  emptied, the message said saved, and the old number stayed.
- Importing the same property file twice made every property twice. "Owned" was
  stored as typed, so the owned totals never counted it.
- One click deleted a custom field and everything stored in it on every record.

**What changed.**

- A routing rule saves with no location. The three list boxes keep what is typed.
- Tenants has an Edit for the name, email, phone and texting consent. The day
  consent was given is recorded when it is ticked, kept through other edits, and
  removed with the consent.
- A lease that has not started names its tenants, each with a button to take them
  off. Once a lease has started the server refuses. Both the lease and the tenant
  must belong to the account.
- New lease starts blank after a lease is made, and keeps what was typed when it
  wasn't.
- An emptied unit box is saved as not known, never as zero.
- A property import skips a parcel already on file (same APN, state and county)
  or already in the file, and says which rows and why. Lots with different lot
  numbers stay separate, and a deleted parcel can be brought back.
- An imported status is read however it is typed ("Under Contract"). A word that
  isn't a status is refused by row, with the list, in the preview too.
- Deleting a custom field asks first and says how many records lose something.
  Only owners and admins can do it.

**Proof.** Thirty-two deliberate breaks of the fixes each fail a test. The tests around it: 2802 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A tenant can't be removed from the Tenants page. The route exists and keeps
  what the law requires; it needs its own screen.
- Screening results and the approved or denied status are not in the tenant edit:
  they belong to the screening flow.
- Members can still create and edit custom fields.
- A property file is checked against the plan's limit before repeated rows are
  taken out, so a mostly repeated file near the limit can be refused.
- Two imports of one file at the same moment can still both add a parcel.
- Properties already doubled, or stored with a status such as "Owned", are not
  repaired.
- Not tried in a real browser.
