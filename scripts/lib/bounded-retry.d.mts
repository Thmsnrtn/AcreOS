/** Types for scripts/lib/bounded-retry.mjs (see its header). */
export function isTransientStatus(status: number): boolean;
export function isRateLimitedStatus(status: number): boolean;
export function retryDelayMs(
  attempt: number,
  retryAfter?: string | null,
  deps?: { random?: () => number; now?: () => number },
): number;
export interface BoundedRetryOptions<R> {
  isRetryable: (status: number) => boolean;
  maxRetries: number;
  budgetMs: number;
  onRetry?: (info: { status: number; retry: number; maxRetries: number; delayMs: number }) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}
export function withBoundedRetry<R extends { status: number; retryAfter?: string | null }>(
  attempt: () => Promise<R>,
  options: BoundedRetryOptions<R>,
): Promise<{ res: R; retries: number; waitedMs: number; exhausted: boolean }>;
