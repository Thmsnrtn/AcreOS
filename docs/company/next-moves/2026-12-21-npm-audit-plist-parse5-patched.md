## 2026-12-21 — Main's npm audit is green again: plist and parse5 patched, nothing accepted

**Seat:** cloud lane, builder of record (desk 7927240310, option 2: a real patch with no acceptance entry).

### What was red

On main `daf962d46`, `npm Dependency Audit` failed, and so did `Security Gate`. `Security Gate` aggregates `npm-audit`, `codeql`, `trivy-image` and `trivy-fs`. Its log on that run reads npm audit `failure` and the other three `success`, so it was red only because the npm audit was.

| Advisory | Package | Severity | How it reaches us |
|---|---|---|---|
| GHSA-rwwr-mcmf-whxp | `plist` < 5.0.1 (uncontrolled recursion in the binary parser) | high, ×5 | `@capacitor/cli` 8.6.3 (a direct dependency) → `plist` 3.1.0, and through `native-run`, `simple-plist` and `xcode` |
| GHSA-wp8c-jm64-5g84 | `parse5` 7.0.0–8.1.0 (low-surrogate DoS) | high | `jsdom` 29.1.1, pulled in by `isomorphic-dompurify` (server: `publishArtifact.ts`; and the client sanitizers) and by vitest. It went high after main's last audit run. |

**Reachability.** The plist chain lives in the Capacitor CLI toolchain (`npx cap sync/open/run`): it reads the iOS project's plists on a developer machine and never runs in the server or the bundle. parse5 is different. jsdom's parser runs server-side whenever `isomorphic-dompurify` sanitizes HTML, so that one is a production path. Both are patched, neither is accepted, and `security/npm-audit-accepted.json` is unchanged.

### What changed

- `package.json` `overrides` gains a scoped entry: `"plist": { ".": "^5.2.2", "@xmldom/xmldom": "^0.9.10" }`. plist 5 needs xmldom 0.9. The repo's global override pins `@xmldom/xmldom` to `^0.8.15` for everything else, and that pin is untouched; only plist's own copy is nested at 0.9.12.
- `package-lock.json`:
  - `plist` 3.1.0 → 5.2.2, with a nested `@xmldom/xmldom` 0.9.12;
  - `parse5` 8.0.1 → 8.1.1, which is inside jsdom's own `^8.0.1` range;
  - `entities` 8.0.0 → 9.0.0, a parse5 dependency whose only consumer is parse5.

### Proof

- Running `scripts/npm-audit-gate.mjs` with `security/npm-audit-accepted.json` (CI's own gate script and accept list) gives:
  - on this lockfile: **PASS**, critical 0, high 0, low 1;
  - on main's lockfile: **FAIL**, 6 high.
- `npm ci` rc 0 on a clean install.
- Capacitor smoke on the installed tree:
  - `npx cap --version` reports 8.6.3;
  - simple-plist string and file round trips are equal;
  - `native-run`'s plist build/parse round trip is equal;
  - the CLI's `spm.js` and `cordova.js` modules and native-run's `lockdown.js` all load.
- plist 5 is ESM-only, and its consumers call `require("plist")`. On Node 22, which CI pins, require(esm) loads it. Consumers use only `.parse` and `.build`, which are both present.
- Full vitest suite on this tree: 2,250 files passed, 190 skipped; 29,621 tests passed, 0 failed (rc 0).
- `npm run check`: rc 0.

### Left open

- The 1 low (below the gate's blocking threshold) stays as reported.
- Confirming `npm Dependency Audit` AND `Security Gate` green on this PR's exact head is CI's job and the desk's Tier A audit. I don't infer it.
