## 2026-12-18 — The nightly self-test's production-host check catches a trailing-dot FQDN (#1472 N1)

**What was wrong.** `nightlyVerticalSelfTest.test.ts` forbids any production hostname anywhere in the nightly workflow. It compared host-like tokens exactly: `acreos.io`, or a name ending in `.acreos.io`. A fully-qualified name may end in a root dot, though, and `acreos.io.` resolves exactly as `acreos.io` does. That token matched neither form, so a bare `acreos.io.` in a step passed the gate. Desk verdict 7832589312 recorded this as N1.

A URL form (`https://api.acreos.io./…`) was already refused, because the URL check allow-lists exact hosts. The gap was the non-URL token.

**What changed.** One normaliser, `normaliseHost` (lowercase, strip trailing dots), is applied before both host comparisons. The token predicate is now a named function, `productionHostTokens`, and a canary test pins it. That test lists six production spellings that must be caught, including `acreos.io.`, `ACREOS.IO.` and `api.acreos.io.`. It also lists four non-production names that must not be flagged, including `acreos.io.staging-proxy.example`.

**Falsified.** Each mutation was applied, then reverted:
- `echo "target acreos.io."` injected into a walk step: main's gate stays green (17/17), this gate goes red (1 failed).
- `normaliseHost` reduced to lowercase-only: the canary goes red.
- Restored: 18/18.

**Carried, unchanged.** Desk N2 still stands. The AST gate does not track aliasing, destructuring or element access. `verdict`, `why` and `step` are trusted by construction.

**Next.** After #1473 lands, wire `readNightlySelfTest()` into the Letter.
