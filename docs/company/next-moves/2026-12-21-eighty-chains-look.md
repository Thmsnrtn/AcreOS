## 2026-12-21 — The new Eighty Chains logo, everywhere a person sees it

The product was renamed. This is the look half: logo, icons, share images,
colors, and the identity of the phone and desktop apps. The words are a
separate change.

It is built on top of the name-and-address change (#1650) and includes its
commits until that one lands.

### What was wrong

- Every page, icon, launch screen, share card and email still showed the old
  logo, or a letter "A" in a tile.
- The phone apps had the stock placeholder icon and launch image that the
  scaffold ships with, and the desktop app's icon files were broken or empty.
- Old brown and orange brand colors were left in emails, PDFs, the sign-in
  form, the API docs page and the offline map page.
- A few labels were white on the bright accent, or the accent on itself. Both
  became unreadable once the accent turned lime.
- On a white-label workspace, the collapsed menu showed our logo to the
  tenant's people.

### What changed

- One logo, in `shared/brandLogo.ts` and
  `client/src/components/eighty-chains-logo.tsx`. The land takes the color of
  the text around it. One parcel is always lime. The name is drawn, never typed.
- `node scripts/generate-icons.mjs` now draws every image: web icons and launch
  screens, iOS, Android, the desktop app (including `.ico` and `.icns`), the
  link-preview card and the email logo.
- At 16 and 32 pixels the mark fills more of the tile, so it stays readable in a
  browser tab.
- Emails open with the logo on white and use one green button. PDFs, sign-in
  and the leftover brown screens use Fieldstone's colors. Bedrock and Meridian
  are unchanged, and brass stays as the second chart color.
- The phone app is `com.eightychains.app` and the desktop app is
  `com.eightychains.desktop`. The phone app has never been submitted to a store,
  so nobody has it. If anyone was ever given a desktop build, the new one
  installs beside it as a separate app.
- White-label workspaces show only their own name in the menu and in setup.
  A saved brand name equal to our own product name does not count as one, so
  those workspaces keep our logo (`ownNameKeepsOurLogo`, 3 tests, red with the
  rule removed).
- `capacitor.config.ts` lost two iPhone options its library does not know: one is
  for Android only, the other is set in `Info.plist`. Neither did anything.

### Proof

- 106 test files around the change: 1,783 tests pass. They include the rewritten
  `installedBrandAssets.test.ts` and the new `nativeAppIdentity.test.ts` and
  `eightyChainsLogo.test.tsx`.
- Thirteen deliberate breaks, one at a time, each turned a test red: a moved
  line in the favicon, a second lit parcel, the name outlines pulled into the
  browser bundle, a letter tile back in the header, the old iOS launch image, a
  different app ID in one iOS block, in the Android namespace and in the Android
  package, the old desktop link scheme, a logo with no name for screen readers,
  a parcel that follows the text color, our mark in a white-label menu, and the
  name typed on the share card.
- Browser code: customer 7,383 KB of 7,514; founder 2,150 KB of 2,155.
- Looked at in a browser: the landing and pricing pages at three widths, the
  logo in all three colorways in light and dark, an email, the share card, and
  the icons at 16, 32 and 180 pixels.
- Looked at the signed-in menu in a browser, with stand-in data: open and
  collapsed, light and dark. A white-label workspace shows only its own name.
- Put together with #1650 on main `6fc927c21`: its own tests and the
  name-and-address rules pass, 127 of 127.
- Not built: the iOS, Android and desktop apps.

- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- The web addresses inside the desktop and phone projects are the old ones.
  They move when the domain moves.
- Links that open the phone app (`eightychains://`) are not registered in either
  phone project, and nothing reads them. That was already so.
- Two borrower- and signer-facing places still show our name to a customer's
  counterparties: the borrower statement email header
  (`server/services/periodicStatements/delivery.ts`) and the document signing
  page (`client/src/pages/sign-document.tsx`).
- The phone notification icon named in `capacitor.config.ts` does not exist in
  the Android project.
