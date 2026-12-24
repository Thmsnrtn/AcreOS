# Founder decisions — 2026-12-22 (Eighty Chains)

**Date:** 2026-12-22

**Source:** the founder's instruction to rename the product. Only the founder can
rescind these.

## The decisions

1. **The product is Eighty Chains.** Two words, both capitalized, always spelled
   out wherever a person reads it. This replaces decision 9 of
   `founder-decisions-2026-10-18-fieldstone.md`.
2. **The accent is lime, not brass.** This replaces the brass part of decision 1
   of the same file. Forest, limestone and sage stay, and so does everything else
   that file decides: three colorways, one structure, one typography system.
3. **The main address will be `eightychains.com`.** `80chains.com` and `acreos.io`
   forward to it. Until that switch the app and the site stay at `acreos.io`.
4. **The assistant is still Pax.**
5. **Internal names stay as they are.** Database and table names, applied
   migrations, hosting app names, metric, queue and bucket names, the `--acr-*`
   tokens and `acr-` classes, the `@acreos/*` packages, the `x-acreos-*` headers,
   browser storage keys, cookies and cache names. Nobody reads them, and changing
   one breaks something that works.
6. **History stays as written.** Past founder decisions, past hand-off entries
   and archived documents keep the name they were written with.
7. **Production changes in one switch the founder approves.** Nothing goes live
   under the new name piece by piece.

## Waiting for the founder

The terms, the privacy policy, the data processing agreement, the terms riders
and wording a person consents to or signs still carry the earlier name. They
change only when the founder approves the exact text.

## Where they live

- `docs/voice.md` §0: how the name is written and said.
- `tests/unit/oldNameStaysGone.test.ts`: fails when the earlier name comes back
  in anything a person reads.
- `server/utils/storedProductName.ts`: shows text this app stored before the
  rename under the current name.
