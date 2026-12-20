/**
 * The ONE rule for "is a Mapbox token configured, and which one".
 *
 * The client map no longer needs a token (MapLibre with open tiles; see
 * `client/src/lib/map-engine.ts`, `isMapEngineConfigured()`). What still uses
 * Mapbox is the server: the field reverse-geocode proxy
 * (`/api/geocode/reverse`), the setup wizard's token check, the credential
 * liveness probe, and the readiness surfaces that report on them.
 *
 * Before this module each of those carried its own list of accepted env names,
 * and the lists disagreed. With only MAPBOX_PUBLIC_TOKEN set, the setup wizard
 * reported "Mapbox token valid" while reverse geocoding answered 503. With only
 * MAPBOX_TOKEN set, geocoding worked while the launch checklist and the wizard
 * said "not configured". Every reader now asks this resolver, and
 * `tests/unit/mapboxTokenOneResolver.test.ts` fails if a server file reads one
 * of these names on its own.
 */

/** Accepted names, in precedence order. VITE_MAPBOX_ACCESS_TOKEN is canonical. */
const MAPBOX_TOKEN_NAMES = [
  "VITE_MAPBOX_ACCESS_TOKEN",
  "VITE_MAPBOX_TOKEN",
  "MAPBOX_TOKEN",
  "MAPBOX_PUBLIC_TOKEN",
] as const;

type MapboxTokenName = (typeof MAPBOX_TOKEN_NAMES)[number];

interface ResolvedMapboxToken {
  /** The env name that supplied the token. */
  name: MapboxTokenName;
  value: string;
}

/** The first accepted name with a non-blank value, or null. */
function resolveMapboxToken(env: NodeJS.ProcessEnv = process.env): ResolvedMapboxToken | null {
  for (const name of MAPBOX_TOKEN_NAMES) {
    const value = env[name]?.trim();
    if (value) return { name, value };
  }
  return null;
}

/** What the token powers, for readiness copy. One sentence, kept with the rule. */
const MAPBOX_TOKEN_POWERS =
  "Turns a dropped pin into an address (field reverse-geocoding). The map itself needs no token.";

export const mapboxToken = {
  names: MAPBOX_TOKEN_NAMES,
  resolve: resolveMapboxToken,
  powers: MAPBOX_TOKEN_POWERS,
};
