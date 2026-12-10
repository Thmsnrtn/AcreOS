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
 * WHY THE BUDGET IS TWO RETRIES
 * The original budget was one retry. On two consecutive days the stall
 * drew TWO consecutive attempts in the same run — the first attempt and
 * the single retry both parked — and reddened a post-deploy smoke each
 * time (2026-12-08, main 7fe2a2d7, Clerk suite; 2026-12-09, main
 * 748bab5a, both suites; diagnosis in the fleet record
 * diag-smokes-748bab5a-2026-12.md). In every one of those runs the NEXT
 * sign-in after the two stalls succeeded: a sibling test's sign-in
 * inside the same failing run, or the re-run's first attempt. The
 * 2026-12-09 recurrence also stalled against a warm ~12-minute-old
 * machine while the sibling suite's five sign-ins passed in the same
 * minutes, so the stall is a per-attempt draw, not a cold-start window —
 * a warm-up beat would not change the draw, and none is taken. A second
 * retry is exactly the draw that succeeded in the re-runs.
 *
 * THE RULE
 * Up to MAX_FACTOR_TWO_STALL_RETRIES more attempts (a bound of
 * 1 + MAX_FACTOR_TWO_STALL_RETRIES attempts in total), and only when
 * the failed attempt left the page parked on the factor-two step. Every
 * other failure — a wrong password, a Clerk error, an app redirect
 * loop, a timeout anywhere else — is rethrown untouched, and so is a
 * failure of the final attempt: a failed last retry is a real failure,
 * and its error is the one that propagates.
 *
 * THE MARKER
 * Every retry is announced through `onRetry` before the retry starts,
 * numbered (`retry N of MAX`), so the pattern stays countable instead
 * of disappearing into a green run. `factorTwoStallMarker` is the one
 * line callers print.
 *
 * No Playwright import on purpose: the policy is plain so it can be
 * unit-tested without a browser (tests/unit/factorTwoStallRetry.test.ts).
 */

export const FACTOR_TWO_STALL_MARKER = "CLERK-FACTOR-TWO-STALL-RETRY";

/**
 * The most retries a single sign-in gets after a factor-two stall:
 * at most 1 + MAX_FACTOR_TWO_STALL_RETRIES attempts in total. Bounded
 * on purpose — a third consecutive stall fails the test loudly.
 */
export const MAX_FACTOR_TWO_STALL_RETRIES = 2;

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

export function factorTwoStallMarker(where: string, url: string, retryNumber: number): string {
  return `[${FACTOR_TWO_STALL_MARKER}] ${where}: sign-in attempt stalled at ${url} — retry ${retryNumber} of ${MAX_FACTOR_TWO_STALL_RETRIES}; a stall on the final retry fails the test`;
}

export interface FactorTwoStallRetryHooks {
  /** Where the page is now; read after a failed attempt. */
  currentUrl: () => string;
  /** Announce the retry (log marker, annotation) before it starts. */
  onRetry: (info: { url: string; error: unknown; retryNumber: number }) => void;
  /** Put the page somewhere the attempt can start again from scratch. */
  resetForRetry: () => Promise<void>;
}

export async function withFactorTwoStallRetries<T>(
  attempt: () => Promise<T>,
  hooks: FactorTwoStallRetryHooks,
): Promise<T> {
  let retriesUsed = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const url = hooks.currentUrl();
      if (!isParkedAtFactorTwo(url) || retriesUsed >= MAX_FACTOR_TWO_STALL_RETRIES) {
        throw error;
      }
      retriesUsed += 1;
      hooks.onRetry({ url, error, retryNumber: retriesUsed });
      await hooks.resetForRetry();
    }
  }
}
