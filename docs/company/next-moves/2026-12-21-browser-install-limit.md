## 2026-12-21 — A slow browser download no longer cancels a pull request's checks

## What was wrong

Twelve workflows install Playwright's browsers with `npx playwright install --with-deps`. It downloads about 90 Ubuntu packages and has no time limit. On 2026-12-22 GitHub's default mirror served them at a few KB a second. One job was cancelled after 44 minutes, before a single test had run, and the pull request showed a cancelled check. The same step took 24 and 48 minutes on two other runs that day. It normally takes 1 to 7.

## What changed

- `scripts/ci/install-playwright.sh` runs the same command with a limit on each try: 4, 5 and 6 minutes. Packages already downloaded are kept, so a retry carries on. Retries use Ubuntu's own mirror.
- If every try fails, the step says so in one line, and says that no test ran.
- All twelve workflows use it. No test, runner or job limit changed.

## Proof

- `tests/unit/playwrightInstallHasALimit.test.ts` runs the script against a stand-in that stalls, one that errors and one that works. It also reads every workflow and composite action, and fails if one installs Playwright directly.
- `playwrightJobsPinnedRunner.test.ts` now recognises the script, so those twelve jobs are still held to ubuntu-24.04.
- Six mutations, each red: no limit, no change of mirror, a failure that exits 0, limits longer than the shortest job, a workflow calling Playwright directly, and one of these jobs on ubuntu-latest.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- The retry on a real slow mirror can only be seen on GitHub. The first run of each workflow on this branch shows the ordinary path.
