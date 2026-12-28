## 2026-12-28 — The logo and pictures reach the deployed site

**What was wrong.** `.dockerignore` left out all of `client/public/images`, so none of those pictures were in the deployed image. The app's logo lost its name (it is drawn from `brand-logo.svg`), emails lost their logo, shared links lost their picture, and the sign-in page lost its photo. Seen on staging right after the rename landed, and older than it: the folder has been left out since 1 December or earlier. Nothing noticed, because tests read the files from the repo and the server answered a missing picture with the app's page and a 200.

**What changed.**

- The folder ships (6.4 MB).
- A picture that isn't there is a 404, not the app's page.
- The logo, icons and share picture are kept in the browser for an hour instead of a year. They keep their file names when the brand changes, so a year's copy would show the old one.
- One grammar slip in the platform email tool's description ("an RANGEMERIDIAN USER").

**Proof.** `tests/unit/deployedPictures.test.ts` reads `.dockerignore` the way Docker does and fails if any file under `client/public`, `client/src`, `server` or `shared` is left out, if the code names a picture that doesn't exist, or if a missing picture answers 200. Seven deliberate breaks each fail it. All 48 neighbouring test files pass, database ones included. The repo's 34 other checks, lint and type check pass.

**Left open.**

- Check `/images/brand-logo.svg` and `/images/brand-share.png` on staging after this deploys. Both must come back as images.
- `docs/` is also left out, so the founder chat's strategy documents (`server/services/solene/chat/strategyDocs.ts`) are never found on a deployed server. It says they are missing rather than inventing them. Not changed here.
- `client/src/lib/aerial-images.ts` has no callers.
