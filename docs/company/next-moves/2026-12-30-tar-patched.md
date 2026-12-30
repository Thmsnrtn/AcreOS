## 2026-12-30 — The tar package is patched, so the security check passes again

**What was wrong.**

- `npm Dependency Audit`, and `Security Gate` with it, went red on every pull request on 2026-12-30 with no change of ours. New advisories were published for `tar`, two of them high (GHSA-q6pp-gp3x-fc7h, GHSA-qxp6-2fh7-hvwj). We had 8.0.4.

**What changed.**

- `tar` goes from 8.0.4 to 8.1.9 in the lockfile, and the floor in `overrides` from `^8.0.0` to `^8.1.9`. Nothing else in the lockfile moves, and nothing was added to the accepted list.
- 8.1.9 is the first version none of the advisories covers. Newer ones exist; the newest was two days old, so the older fixed one was taken.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.

**Proof.** CI's own gate script fails on main's lockfile and passes on this one: critical 0, high 0. `npm install` leaves the lockfile as it is. The only user of `tar` here is the Capacitor command line, a developer tool that unpacks its project template with `extract({ file, cwd })`; that call was run against 8.1.9 on Node 22 and unpacks. The server and the browser code never load it.

**Left open.**

- Two low advisories remain, on `hono` and `serialize-javascript`. The gate does not block on low.
