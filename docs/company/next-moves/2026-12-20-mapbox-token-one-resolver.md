## 2026-12-20 — Mapbox token: one resolver, and readiness stops saying the map needs it (cloud lane)

**The defect.** Seven server readers decided "is a Mapbox token configured", using five different lists of env names:

| Reader | Names it accepted |
|---|---|
| reverse-geocode proxy (`/api/geocode/reverse`) | `VITE_MAPBOX_ACCESS_TOKEN`, `VITE_MAPBOX_TOKEN`, `MAPBOX_TOKEN` |
| setup wizard "Test" (`/api/setup/validate/mapbox`) | `VITE_MAPBOX_ACCESS_TOKEN`, `MAPBOX_PUBLIC_TOKEN` |
| launch checklist (`/api/founder/launch-readiness`) | `VITE_MAPBOX_ACCESS_TOKEN` only |
| integration readiness | the geocode proxy's three |
| credential liveness probe | all four |
| founder intelligence `hasMaps` | `VITE_MAPBOX_ACCESS_TOKEN`, `MAPBOX_PUBLIC_TOKEN` |
| property vision re-imaging | `MAPBOX_PUBLIC_TOKEN` first, then two others |

Two consequences:
- With only `MAPBOX_PUBLIC_TOKEN` set, the wizard said **"Mapbox token valid"** while reverse geocoding answered **503**.
- With only `MAPBOX_TOKEN` set, geocoding worked while the launch checklist and the wizard said "not configured".

Separately, the launch checklist called the token "Required for the map view and GIS features" at **core** priority. Integration readiness and the liveness probe said the map shows "map unavailable" without it. That is false: the client map is MapLibre on open tiles and needs no token (`client/src/lib/map-engine.ts`: "The engine needs no token any more").

**What changed.**
- `server/utils/mapboxToken.ts` is the one resolver. It accepts four names, canonical first, ignores blank values, and reports which name supplied the token.
- All seven readers use it.
- The launch-checklist item becomes "Mapbox reverse geocoding". It moves from `core` to `launch` priority, and its description says what the token powers and that the map needs none.
- The readiness `whenDark` and `impact` copy says the same, and so does the `secretsValidation` description.

**Gate.** `tests/unit/mapboxTokenOneResolver.test.ts`:
- the resolver's semantics;
- behavioural equivalence: each name set alone, and none set, give the same verdict from integration readiness and the liveness probe;
- the population: every server `.ts` file is scanned, comments stripped. Only five files may name a token variable, each pinned to an exact count with a reason. `server/static.ts` may name only the public `VITE_` names, so a server-only token cannot be forwarded to the browser;
- the adopter list;
- the launch item's shape;
- the out-of-process `scripts/vendor-health-probe.mjs` list must match the resolver's.

Falsified: 13 of the new tests fail on main's code. 14 product mutations, all 14 red.

**Not changed, for whoever picks it up.**
- `server/static.ts` still forwards the public token into the client runtime config, but no client code reads it any more. Removing the forward is a small, separate cleanup.
- The founder setup wizard's client copy (`founder-setup-wizard.tsx`) still lists the token under "mapbox" with no explanation. It was left alone because the founder bundle has ~460 B of headroom (measured 2,319,920 B against 2,320,384 B).
