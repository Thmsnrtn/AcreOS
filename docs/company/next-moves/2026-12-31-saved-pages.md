## 2026-12-31 — A saved county site opens the page you saved, and land status notes can be typed

**What was wrong.** On the Pax page, "My county sites" kept only the website's main address. Someone who pasted the county's search page was shown "added", the rest of the address was dropped without a word, and Pax then opened the home page, where there is often no search box. Two counties that share one records website couldn't both be listed: the second was refused as already there. When a site asked for a human check, Pax advised adding the results page to the list, which could never work.

On a parcel's Land status tab, choosing a status opens the confirm window at once. The box for verification notes sat on the card behind that window, so nobody could type in it, and Cancel took it away. The audit log says who changed the status and has never had a note.

**What changed.**

- A county site is saved with the page that was pasted, and Pax starts from that page. The list shows the whole address.
- Two counties on one website can both be listed. Asking for one by its name opens its own page. Asking by the website's address alone opens its home page, not whichever county was saved first. Pax also takes a page's address without the https, the way the list shows it, on a website that is on the list.
- Two sites can't have the same name, because Pax finds them by name. The screen and the server both check that.
- An address with a port number, or one too long to save, is refused with the reason. It used to be saved without the port, which is a different website.
- A saved page can only ever be on the website it was saved with. The server checks this when it saves and again every time it reads the list.
- The box asks for the search page's address and shows an example of one.
- The land status notes are typed in the confirm window and saved with the change. Cancel clears them. If the save is refused, they stay and the reason is shown.

**Proof.** The list's reader, its save route, Pax's site check and both screens have tests. Twenty-seven deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Sites saved before this keep their home page. Remove one and add its search page to change that.
- Saved sites are opened on the secure address (https), as before.
- Pax still can't search a site whose search box does not put the search in the page address, or one that asks for a human check.
- A note can't be added to a land status without changing the status.
- Not tried on a real county website.
