/**
 * Bounded retry for a smoke fixture's calls against a rate-limited app.
 *
 * The post-deploy smoke suites share one user and fire inside the same
 * window, so the app's rate limiter can answer 429 to a call whose product
 * behaviour is healthy. This is the one retry policy the fixtures use for
 * that: bounded two ways (retry count AND total wait), every retry
 * announced through `onRetry` so a cured trip is visible in the run log,
 * and a status that outlives the budget is returned to the caller to fail
 * on exactly as an immediate failure would.
 *
 * WHICH statuses are retryable is the caller's decision, per call, because
 * it depends on what the call does:
 *   - an idempotent read may retry any transient status (429, 5xx);
 *   - a mutation may retry ONLY a status that proves nothing was done. A
 *     429 from the rate limiter is answered before the handler runs. A 5xx
 *     is not such a proof and must not be retried for a mutation.
 *
 * No I/O of its own: the clock, the sleep and the randomness are injected
 * so the policy is unit-tested without waiting (tests/unit/
 * smokeBoundedRetry.test.ts).
 */

/** Any transient status: safe to retry for an idempotent read. */
export function isTransientStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Rate-limited only: the one status a mutation may retry. */
export function isRateLimitedStatus(status) {
  return status === 429;
}

/**
 * Delay before the next retry: the server's Retry-After when it sends a
 * usable one (delta-seconds or HTTP-date, capped at 30s), else exponential
 * backoff (2s base, doubling, 20s cap) with ±25% jitter.
 */
export function retryDelayMs(attempt, retryAfter, { random = Math.random, now = Date.now } = {}) {
  if (retryAfter) {
    const secs = Number(retryAfter);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 30_000);
  }
  const base = Math.min(2_000 * 2 ** attempt, 20_000);
  return Math.round(base * (0.75 + random() * 0.5));
}

/**
 * Call `attempt` until it returns a status that is not retryable, or the
 * budget is spent. Returns the LAST response with how many retries were
 * made and how long was waited; it never throws for a status and never
 * decides pass/fail — the caller's assertions do.
 *
 * `attempt` resolves to `{ status, retryAfter? , ... }`.
 */
export async function withBoundedRetry(attempt, {
  isRetryable,
  maxRetries,
  budgetMs,
  onRetry = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  random = Math.random,
}) {
  if (typeof isRetryable !== "function") throw new TypeError("withBoundedRetry: isRetryable is required");
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new TypeError("withBoundedRetry: maxRetries must be a non-negative integer");
  if (!Number.isFinite(budgetMs) || budgetMs < 0) throw new TypeError("withBoundedRetry: budgetMs must be a non-negative number");
  const startedAt = now();
  let retries = 0;
  for (;;) {
    const res = await attempt();
    const waitedMs = now() - startedAt;
    if (!isRetryable(res.status)) return { res, retries, waitedMs, exhausted: false };
    const delay = retryDelayMs(retries, res.retryAfter, { random, now });
    if (retries >= maxRetries || waitedMs + delay > budgetMs) {
      return { res, retries, waitedMs, exhausted: true };
    }
    retries += 1;
    onRetry({ status: res.status, retry: retries, maxRetries, delayMs: delay });
    await sleep(delay);
  }
}
