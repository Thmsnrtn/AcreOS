## 2026-12-31 — The file-pattern library gets its security patch

**What was wrong.** A medium-severity advisory for `minimatch` was added to the public lists on 2026-12-30 (CVE-2026-162207, GHSA-p9q2-3w37-w9wr): a crafted file pattern can use too much of the processor. "Trivy Filesystem & Secret Scan" now fails on every new pull request until it is patched. The app uses the library in one place, to compare the file patterns two coding agents have claimed (`server/services/solene/agentClaims.ts`); the rest is build tools.

**What changed.**

- `minimatch` 11.0.10 → 11.0.25, the first patched version, in `package.json` and `package-lock.json`.
- The two packages it brings with it move as it requires: `brace-expansion` 5.0.12 → 5.1.6 and `@isaacs/nonrecursive-glob-match` 1.1.0 → 1.1.14. No other package moved.

**Proof.**

- The scan failed on version 11.0.10 on the first pull request opened after the advisory (#1779). It names 11.0.25 as the fix. The lock file now holds a single 11.x copy, at that version.
- Both versions were asked the same 2,082,570 questions: 30 patterns with 7 settings each, against every file name in this repository and nine odd ones. The answers are identical.
- The npm dependency gate passes. CI runs the scan and the rest.

**Left open.**

- The advisory was not reproduced here.
- The 3.1.5 copies used only by lint are not named by the scan, which skips development packages, or by `npm audit`.
- `agentClaims.ts` imports `minimatch` without `package.json` listing it as a dependency of ours; it is there because other packages need it.
