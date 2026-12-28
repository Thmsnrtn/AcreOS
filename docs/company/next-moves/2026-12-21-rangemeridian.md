## 2026-12-21 — The product is called RangeMeridian

### What was wrong
The founder renamed the product on 2026-12-24. Every screen, email, printed page
and icon still carried the earlier name and logo.

### What changed
- **The name.** Everything a person reads says RangeMeridian: screens, emails,
  letters, exports, help pages, Pax's own words and the app's install names. Pax's
  support files are included, words only, by the founder's ruling.
- **The logo.** Four strips of land drawn as an M, one strip lit in brass. All 52 app icons,
  tab icons, splash screens and share pictures are redrawn from one source.
- **The colors are AcreOS's again.** The last rename also recolored the product:
  lime in place of brass, and new colors on the landing page, the sign-in box,
  emails and PDFs. The founder wants the colors left alone, so each one is back to
  its value from just before that change (`e57926998^`). `index.css` is identical
  to that version. Kept from it: the fixes where text sat on its own color and
  could not be read, now in brass, and the launch screens of the phone apps, which
  never shipped.
- **The next rename is smaller.** The logo's code and file names say "brand"
  instead of the product's name.
- **Text already stored** under either earlier name (a white-label footer, a
  template note, a flag description, the ad profile, Pax's old signatures) shows
  the current name. Anything a person wrote is left alone.
- **The gate knows both earlier names.** `oldNameStaysGone.test.ts` refuses either
  one, and misspellings of the new one. `brandSingleSource.test.ts` also watches
  for the new domains written outside `shared/brand.ts`.

Decisions: `docs/company/founder-decisions-2026-12-24-rangemeridian.md`.

### Proof
- Nine deliberate breaks, one at a time (the lime back in the screens, a fixed or
  wrong brass in the logo, either earlier name in an email or a Pax tool, "Range
  Meridian" in a page title, the new domain written by hand, a stored-text rule
  removed, the icons' color changed): each one fails a test.
- `npm run check`: rc 0

### Left open
- **Legal and consent wording** (terms, privacy policy, data agreement, renewal and
  e-sign consent) keeps the first name until the founder approves the exact text.
- **The main address stays `acreos.io`** until `rangemeridian.com` answers. Then it
  is one line in `shared/brand.ts` plus the files `brandStaticFiles.test.ts` lists.
- Kept on purpose: database names, hosting names, headers, browser storage keys and
  past decision records.
- One of the three colorways is also called Meridian. It keeps its name.
- By hand at the switch: Stripe product names, the email sender name, the uptime
  monitors and the status page.
