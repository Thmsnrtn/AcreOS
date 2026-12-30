## 2026-12-30 — Two libraries get their security patches

**What was wrong.** Two high-severity advisories were added to the registry's list today, and "npm Dependency Audit" fails on every pull request until they are patched.

- `ws` 8.0.0 to 8.23.1 (GHSA-rx28-c24h-x234): a sender can make it hold far more memory than it should. The app uses it for live updates.
- `js-yaml` 4.0.0 to 4.3.2 (GHSA-2xrw-5p2q-h55j): a crafted file can use too much of the processor. Only lint and tests use it, on this repository's own files.

**What changed.** `ws` 8.23.1 → 8.23.4 and `js-yaml` 4.3.2 → 4.3.3, in `package.json` and `package-lock.json`. No other package moved. The lowest `ws` allowed is now 8.23.2, the first patched version.

**Proof.**

- The dependency check failed on both before the change and passes after it.
- Both `ws` versions ran the same script against a local server: connecting, a refused connection, text, binary, empty and split messages, 200 in a row, ping, a message over the size limit, and each way of closing, with and without compression. The results are identical.
- Both `js-yaml` versions read all 34 YAML files under `.github` to the same result.
- The tests that use either library pass on the new versions. CI runs the rest.

**Left open.** Neither advisory was reproduced here. `npm audit` also lists moderate and low advisories, which don't fail the check.
