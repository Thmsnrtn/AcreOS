/**
 * Client runtime form of the sidebar route-hiding registry.
 *
 * The registry DATA is served data, not bundle JS (BD-6 / #524 pattern,
 * founder ruling 2026-12-09): the Vite plugin in vite.config.ts
 * ("acreos-sidebar-hidden-routes") inlines
 * client/src/lib/sidebar-hidden-routes-data.json verbatim into both SPA
 * shells as `window.__SIDEBAR_HIDDEN_ROUTES__` in a classic script that
 * runs before the deferred module bundle, so every consumer below reads
 * the data SYNCHRONOUSLY at first render — the same data, in the same
 * order, with the same timing as when the data lived in this bundle.
 * (A fetched copy would leave a window with no persona gating at all;
 * the sidebar applies the filter in every render, including the first —
 * see the 2026-10-12 incident pinned in sidebarHiddenRoutes.test.ts.)
 *
 * The source of truth stays client/src/lib/sidebar-hidden-routes.ts:
 * the tests and the asset generator (scripts/sidebar-hidden-routes-asset.mts)
 * import it directly, and tests/unit/sidebarHiddenRoutesServedAsData.test.ts
 * pins this module's behaviour to that module's over the full
 * persona-axis cross-product, and the served asset deep-equal to the
 * module's data. Edit the registry THERE and regenerate the asset.
 */
import type {
  InvestorType,
  OrgInvestorType,
  ResolveHiddenRoutesInput,
} from "./sidebar-hidden-routes";

export type { InvestorType, OrgInvestorType, ResolveHiddenRoutesInput };

/** The served-data shape of client/src/lib/sidebar-hidden-routes-data.json. */
export interface SidebarHiddenRoutesData {
  byBusinessType: Record<string, readonly string[]>;
  byDetectedInvestorType: Record<InvestorType, readonly string[]>;
  byOrgInvestorType: Record<OrgInvestorType, readonly string[]>;
  hiddenForEveryone: readonly string[];
  protectedDoorRoutes: readonly string[];
}

declare global {
  interface Window {
    __SIDEBAR_HIDDEN_ROUTES__?: SidebarHiddenRoutesData;
  }
}

// Read off globalThis (in the browser the inline script's
// `window.__SIDEBAR_HIDDEN_ROUTES__ = …` IS the global binding) so the
// pin suite can install the same global under the node test env.
const INJECTED: SidebarHiddenRoutesData | undefined = (
  globalThis as { __SIDEBAR_HIDDEN_ROUTES__?: SidebarHiddenRoutesData }
).__SIDEBAR_HIDDEN_ROUTES__;

if (!INJECTED) {
  // Unreachable while the wiring pins hold (the plugin serves both
  // shells; CI fails if the asset or the injection drifts). If it ever
  // did happen at runtime, an empty registry keeps the shell alive and
  // shows every route — hiding is tailoring, never access control (the
  // routes stay gated server-side) — while this error keeps the break
  // loud instead of silent.
  console.error(
    "[sidebar-hidden-routes] window.__SIDEBAR_HIDDEN_ROUTES__ is missing — " +
      "the shell was served without the registry data; persona route-hiding is DISABLED for this load.",
  );
}

const REGISTRY: SidebarHiddenRoutesData = INJECTED ?? {
  byBusinessType: {},
  byDetectedInvestorType: {} as Record<InvestorType, readonly string[]>,
  byOrgInvestorType: {} as Record<OrgInvestorType, readonly string[]>,
  hiddenForEveryone: [],
  protectedDoorRoutes: [],
};

const PROTECTED_DOOR_ROUTES: ReadonlySet<string> = new Set(REGISTRY.protectedDoorRoutes);

/**
 * Compute the union of hidden routes across all three input axes, plus
 * the routes hidden for everyone. Identical semantics to the source
 * module's resolveHiddenRoutes — see its documentation for the axes and
 * precedence. Returns a stable Array (not a Set) for stable React keying.
 */
export function resolveHiddenRoutes(input: ResolveHiddenRoutesInput): string[] {
  const out = new Set<string>();
  if (input.businessType) {
    for (const r of REGISTRY.byBusinessType[input.businessType] ?? []) out.add(r);
  }
  for (const r of REGISTRY.byDetectedInvestorType[input.detectedInvestorType] ?? []) out.add(r);
  for (const r of REGISTRY.byOrgInvestorType[input.orgInvestorType] ?? []) out.add(r);
  for (const r of REGISTRY.hiddenForEveryone) out.add(r);
  for (const door of PROTECTED_DOOR_ROUTES) out.delete(door);
  return Array.from(out);
}

/**
 * Is a nav href hidden by a resolved hidden set? A route hides every
 * link INTO it, query and hash included. Identical semantics to the
 * source module's isRouteHidden.
 */
export function isRouteHidden(href: string, hidden: readonly string[]): boolean {
  if (hidden.includes(href)) return true;
  const path = href.split(/[?#]/)[0];
  return path !== href && hidden.includes(path);
}
