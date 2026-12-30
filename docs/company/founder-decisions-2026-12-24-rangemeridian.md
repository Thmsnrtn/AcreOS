# Founder decisions — 2026-12-24 (RangeMeridian)

**Date:** 2026-12-24

**Source:** the founder's instruction to rename and rebrand the product. Only the
founder can rescind these.

## The decisions

1. **The product is RangeMeridian.** One word, capital R and capital M, wherever a
   person reads it. This replaces decision 1 of
   `founder-decisions-2026-12-22-eighty-chains.md`.
2. **Its domains are `rangemeridian.com` and `rangemeridian.app`.** The main
   address will be `rangemeridian.com`, and the others forward to it. This replaces
   decision 3 of the same file. Until that switch the app and the site stay at
   `acreos.io`.
3. **The app's colors do not change with the name.** Only the branding is new; the
   colors "refer back to what AcreOS looked like in its most recent state". This
   rescinds decision 2 of the same file (the lime accent). Fieldstone is forest,
   limestone, sage and restrained brass, as decided on 2026-10-18.

## What carries over unchanged

Decisions 4 to 7 of the 2026-12-22 file: the assistant's name (Pax), internal
names, history left as written, and one production switch the founder approves.

## Built on a recommendation, open to change

- **Logo:** four strips of land drawn as an M, with one strip lit in brass.
- **Tagline:** "Know where you stand." It is in the voice guide only. No screen
  uses it yet.

## Waiting for the founder

The terms, the privacy policy, the data processing agreement, the terms riders and
wording a person consents to or signs still carry the first name. They change only
when the founder approves the exact text.

## Where they live

- `shared/brand.ts`: the name and the main address.
- `shared/brandLogo.ts`: the logo. Its code and file names say "brand", not the
  product's name, so a new logo no longer means new names.
- `docs/voice.md` §0: how the name is written and said.
- `tests/unit/oldNameStaysGone.test.ts`: fails when either earlier name comes back
  in anything a person reads.
- `server/utils/storedProductName.ts`: shows text this app stored under an earlier
  name under the current one.
