## 2026-12-31 — Two file-matching libraries get their security patches

**What was wrong.** "Trivy Filesystem & Secret Scan" fails on every new pull request because of four medium-severity advisories added to the public lists on 2026-12-30 and 31.

- `minimatch` (CVE-2026-162207): a crafted file pattern can use too much of the processor. The app uses it in one place, to compare the file patterns two coding agents have claimed (`server/services/solene/agentClaims.ts`).
- `glob` (CVE-2026-162270, CVE-2026-162274, CVE-2026-162277): with certain settings and folder names it can list files it was told to leave out. No code here calls it. It is installed for `rimraf` and `workbox-build`, which nothing here calls either.

**What changed.** Each goes to the first version that fixes everything the scan names, in `package.json` and `package-lock.json`.

- `minimatch` 11.0.10 → 11.0.25, with `brace-expansion` 5.0.12 → 5.1.6 and `@isaacs/nonrecursive-glob-match` 1.1.0 → 1.1.14, which it requires.
- `glob` 14.0.6 → 15.0.5, with `path-scurry` 3.0.0 → 4.1.8, which it requires. `minipass` and a second copy of `lru-cache` leave, because nothing needs them now. Version 14 has no release that fixes the first of the three. What version 15 removed (streams) is not used by `rimraf` or `workbox-build`.

**Proof.**

- The scan failed on `minimatch` 11.0.10, passed with it patched, and ten minutes later failed on `glob` 14.0.6 (both on #1779). The lock file holds one `glob` and one 11.x `minimatch`, at the fixed versions.
- Both `minimatch` versions were asked the same 2,082,570 questions: 30 patterns with 7 settings each, against every file name in this repository and nine odd ones. The answers are identical.
- Both `glob` versions made the same 1,280 listings of this repository's folders, called the way `rimraf` and `workbox-build` call it. The results are identical.
- The npm dependency gate passes. CI runs the scan and the rest.

**Left open.**

- The advisories were not reproduced here.
- `glob` ships with its own built-in copy of `minimatch`, which the scan can't see and which may be older than the patched one.
- The 3.1.5 copies of `minimatch` used only by lint are not named by the scan, which skips development packages, or by `npm audit`.
- `agentClaims.ts` imports `minimatch` without `package.json` listing it as a dependency of ours; it is there because other packages need it.
- `vite-plugin-pwa` and `workbox-window` are in `package.json` and nothing here uses them. Removing them would take `workbox-build` with them.
