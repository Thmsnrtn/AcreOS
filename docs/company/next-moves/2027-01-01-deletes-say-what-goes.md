## 2027-01-01 — Deleting a property says which deals go with it, and deleted leads can be brought back

**What was wrong.** Deleting a property also deletes every deal on it, closed ones included, and withdraws papers out for signature. The window that asked said none of that. Deleting a rehab line took one click, with no question and no record of the money on it. Deleting a lead said three different things: that it was gone for good, that it was "in trash", and that it could be restored "from there". There was no trash to open. A return address that had been mailed from could not be deleted, and the error did not say why.

**What changed.**
- Before a property is deleted, the window says how many deals go with it, how many of those are closed and how many papers are out for signature, with the same warning a deal's own delete window gives. This covers one property, several at once, and removing a lot from a subdivision.
- If that count can't be read, the window says so and nothing can be deleted until a retry works.
- The delete is sent with the count the person was shown. If a deal was added or closed since, the server deletes nothing and the window shows the new count. The property and its deals are now deleted in one save.
- Deleting a rehab line asks first and names the money spent on it. What the line said goes to the audit log in the same save.
- A rehab line with change orders can't be deleted, because the database keeps change orders for good. The window now says that, where it used to end in a general error.
- The filter on the Leads page has a "Deleted" choice, for people who may delete leads. It lists deleted leads, each with Restore, and follows the search box. Every message about a deleted lead now points there.
- Deleting a return address puts it away: it leaves the list and can't be mailed from, and past mailings keep what was printed on them. No migration was needed.

**Proof.** 34 new tests: 16 use the real routes on a real database, and 18 render the windows and pages. One holds a deal half-saved while the delete waits for it. 36 deliberate breaks were made and all were caught, three of them only after the tests were tightened. The tests around it: 9498 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The phone version of the Leads page has no delete and no "Deleted" choice. Leads deleted on a computer are restored there.
- A lead merged into another is also a deleted lead, so it shows in that list. Restoring it brings back the duplicate; it does not undo the merge.
- There is no way to bring back a deleted property or its deals, and the windows say so.
- A deal added in the same moment a property is deleted can still be saved on the deleted property, if its save started after the delete did.
