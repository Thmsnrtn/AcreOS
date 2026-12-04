/**
 * Factor-two stall retry — shared by the staging smokes that sign in
 * through REAL Clerk (tests/clerk-signin-smoke.spec.ts and
 * tests/pax-shell-smoke.spec.ts).
 *
 * WHAT IT ANSWERS
 * On the first sign-in of a fresh browser context, Clerk's new-device
 * step sometimes leaves the widget parked on `/auth#/factor-two` and the
 * sign-in never completes; signing in again goes straight through. The
 * stall has been adjudicated transient and Clerk-side more than once
 * (settled re-runs green on the same head, deploy already finished), so
 * each occurrence was a fresh alarm about something already understood.
 *
 * THE RULE
 * Exactly ONE more attempt, and only when the failed attempt left the
 * page parked on the factor-two step. Every other failure — a wrong
 * password, a Clerk error, an app redirect loop, a timeout anywhere
 * else — is rethrown untouched, and so is a failure of the second
 * attempt: a failed retry is a real failure.
 *
 * THE MARKER
 * Every retry is announced through `onRetry` before the second attempt
 * starts, so the pattern stays countable instead of disappearing into a
 * green run. `factorTwoStallMarker` is the one line callers print.
 *
 * No Playwright import on purpose: the policy is plain so it can be
 * unit-tested without a browser (tests/unit/factorTwoStallRetry.test.ts).
 */

export const FACTOR_TWO_STALL_MARKER = "CLERK-FACTOR-TWO-STALL-RETRY";

/**
 * True only for the sign-in page parked on Clerk's factor-two step.
 * The app mounts `<SignIn routing="hash">` at `/auth`, so the step is
 * carried in the URL hash.
 */
export function isParkedAtFactorTwo(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const onAuthPage = /^\/auth\/?$/.test(parsed.pathname);
  const onFactorTwoStep = /^#\/factor-two(?:[/?]|$)/.test(parsed.hash);
  return onAuthPage && onFactorTwoStep;
}

export function factorTwoStallMarker(where: string, url: string): string {
  return `[${FACTOR_TWO_STALL_MARKER}] ${where}: first sign-in attempt stalled at ${url} — retrying once; a failed retry fails the test`;
}

export interface FactorTwoStallRetryHooks {
  /** Where the page is now; read after a failed attempt. */
  currentUrl: () => string;
  /** Announce the retry (log marker, annotation) before it starts. */
  onRetry: (info: { url: string; firstError: unknown }) => void;
  /** Put the page somewhere the attempt can start again from scratch. */
  resetForRetry: () => Promise<void>;
}

export async function withOneFactorTwoStallRetry<T>(
  attempt: () => Promise<T>,
  hooks: FactorTwoStallRetryHooks,
): Promise<T> {
  try {
    return await attempt();
  } catch (firstError) {
    const url = hooks.currentUrl();
    if (!isParkedAtFactorTwo(url)) {
      throw firstError;
    }
    hooks.onRetry({ url, firstError });
    await hooks.resetForRetry();
    return await attempt();
  }
}
