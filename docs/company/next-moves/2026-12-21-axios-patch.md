## 2026-12-21 — The HTTP library behind our mail clients gets its security patch

**What was wrong.** An advisory published this week, CVE-2026-144616 (GHSA-26pv-57r2-4g6r, medium), covers `axios` 1.21.1. A request built on a base address of only "/" could be sent somewhere the caller did not choose. The scan that reads the lock file fails on it, so every open pull request is red until this lands.

We do not import `axios`. Two libraries bring it in: `lob` (printed mail) and `@sendgrid/client` (the check of a customer's SendGrid key). `lob` never sets a base address and SendGrid's is a fixed `https://` one, so the flaw could not be reached through either.

**What changed.** `package-lock.json` only: `axios` 1.21.1 → 1.22.0, the first patched version, and its `proxy-from-env` dependency is gone because the new version carries that code itself. Both libraries already allow 1.22.0, so `package.json` is untouched. 1.23.0 exists, but it is two days old and adds nothing to the fix.

**Proof.**
- Both libraries were run on each version against a local server: 16 calls each. They cover a postcard, a letter from HTML and from a file, get, list, delete, a refusal, a denied key, a server error, a redirect, an unreachable host, and four emails including a timeout. The requests on the wire and the results handed back are identical.
- Requests still go through a proxy named in the environment, and still skip it for the hosts it excludes.
- `npm ci --dry-run` accepts the lock file. The registry's advisory list names 1.21.1 and not 1.22.0.
- `npm run check`: rc 0

**Left open.** The advisory itself was not reproduced here. No real email or mail piece was sent.
