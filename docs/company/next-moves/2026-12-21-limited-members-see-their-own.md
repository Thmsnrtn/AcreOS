## 2026-12-21 — More pages keep a limited member to their own leads

**What was wrong**

A privacy defect, medium. A member who is limited to the leads assigned to them
could still see some of a colleague's on a few pages.

The test that asks every such route how it applies the rule started from a list of
tables, and two were not on it.

**What changed**

- Those pages show a limited member their own only. Where a page adds up what it
  lists, it adds up what that person sees. A campaign's own figures stay whole:
  they name nobody.
- Opening or changing something that belongs to a colleague's lead answers "not
  found", the same as something that does not exist.
- A list cut to a page is filled with the person's own, however many of a
  colleague's come first.
- Owners, admins and members who are not limited see what they saw before. Tax
  forms are the organization's and are not narrowed.
- The list of tables now holds both. Of the 40 routes it added, 12 are narrowed
  and 28 have a written reason.

**Proof**

`tests/unit/assignedOnlyLeadRoutes.realdb.test.ts` calls the real routes on a real
database as an owner, a member and a limited member, now with more of what the
product keeps behind each lead.
Fifteen deliberate breaks, one or more for each narrowed route, each turned it red.

The 171 test files that name or scan the changed code pass with a real database behind
them: 2,793 tests passed, none failed, one skipped.

`npm run check`: rc 0

**Left open**

- Routes that write to a lead through a table that is still not on the list.
