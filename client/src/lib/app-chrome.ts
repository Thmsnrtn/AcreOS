/**
 * App chrome visibility — the ONE place that decides which persistent,
 * floating or banner elements of the customer shell are on screen.
 *
 * The onboarding wizard (`/onboarding-v2`) is a focused surface: nothing
 * competes with it. While the person is in it, the Pax rail, team chat, the
 * bottom nav (and the quick-add "+" it hosts), the install prompt, and the
 * banner stack (trial / early access) are all off; the five doors are not
 * hidden anywhere else (PROTECTED_DOOR_ROUTES is about persona hiding and is
 * untouched).
 *
 * Every element listed in APP_CHROME_KEYS must be mounted in App.tsx behind
 * `chrome.<key>`; tests/unit/appChromeFirstRun.test.ts pins that, and fails
 * when a new floating element is mounted in the shell without being listed.
 *
 * Install-prompt rule: the prompt is unmounted on the onboarding surface and
 * on mount waits INSTALL_PROMPT_DELAY_MS before showing, so it first appears
 * only after the person has spent that long on a real screen.
 */

export const ONBOARDING_SURFACE_PREFIX = "/onboarding-v2";

export function isOnboardingSurface(location: string): boolean {
  return (
    location === ONBOARDING_SURFACE_PREFIX ||
    location.startsWith(ONBOARDING_SURFACE_PREFIX + "/")
  );
}

function under(location: string, prefix: string): boolean {
  return location === prefix || location.startsWith(prefix + "/");
}

export const APP_CHROME_KEYS = [
  "banners",
  "bottomNav",
  "teamChat",
  "paxRail",
  "installPrompt",
] as const;

export type AppChromeKey = (typeof APP_CHROME_KEYS)[number];

/** Time on a real screen before the install prompt may auto-open. */
export const INSTALL_PROMPT_DELAY_MS = 30_000;

export function appChromeVisibility(location: string): Record<AppChromeKey, boolean> {
  const onboarding = isOnboardingSurface(location);
  const founder = under(location, "/founder");
  return {
    banners: !onboarding,
    // Founder surface is a separate build with its own nav.
    bottomNav: !onboarding && !founder,
    // Team chat is already a first-class surface on the inbox pages.
    teamChat:
      !onboarding && !founder && !under(location, "/inbox") && !under(location, "/team-inbox"),
    // /ai has its own main-area chat; the founder has Atlas.
    paxRail: !onboarding && !under(location, "/ai") && !founder,
    installPrompt: !onboarding,
  };
}
