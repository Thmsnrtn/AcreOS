/**
 * Generates client/src/lib/sidebar-hidden-routes-data.json — the
 * served-data form of the sidebar route-hiding registry (the BD-6 /
 * #524 pattern, applied to the shell registry at the founder's ruling,
 * 2026-12-09).
 *
 * The TypeScript module (client/src/lib/sidebar-hidden-routes.ts) stays
 * the source of truth: the tests import it synchronously, exactly as
 * before. The JSON carries the module's DATA verbatim — the three
 * persona axes, the hidden-for-everyone list, and the protected-door
 * list. The Vite plugin (acreos-sidebar-hidden-routes in vite.config.ts)
 * inlines this JSON into both SPA shells as
 * window.__SIDEBAR_HIDDEN_ROUTES__ before the bundle executes, and the
 * client runtime module (client/src/lib/sidebar-hidden-routes-runtime.ts)
 * reads it synchronously — so the registry's bytes leave the bundle
 * gate's JS total without any consumer becoming asynchronous.
 * tests/unit/sidebarHiddenRoutesServedAsData.test.ts pins this JSON
 * deep-equal to the module's data, so a stale regeneration fails CI.
 *
 * Run: npx tsx scripts/sidebar-hidden-routes-asset.mts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  _SIDEBAR_HIDDEN_ROUTES_REGISTRY,
  _SIDEBAR_PROTECTED_DOOR_ROUTES,
  _SIDEBAR_HIDDEN_FOR_EVERYONE,
} from "../client/src/lib/sidebar-hidden-routes";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outPath = path.join(rootDir, "client/src/lib/sidebar-hidden-routes-data.json");

const data = {
  byBusinessType: _SIDEBAR_HIDDEN_ROUTES_REGISTRY.byBusinessType,
  byDetectedInvestorType: _SIDEBAR_HIDDEN_ROUTES_REGISTRY.byDetectedInvestorType,
  byOrgInvestorType: _SIDEBAR_HIDDEN_ROUTES_REGISTRY.byOrgInvestorType,
  hiddenForEveryone: [..._SIDEBAR_HIDDEN_FOR_EVERYONE],
  protectedDoorRoutes: [..._SIDEBAR_PROTECTED_DOOR_ROUTES],
};

writeFileSync(outPath, JSON.stringify(data, null, 2) + "\n");
console.log(`wrote ${outPath} (${JSON.stringify(data).length} bytes minified)`);
