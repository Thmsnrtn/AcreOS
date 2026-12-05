/**
 * The Buy-and-Hold rent smoke survives a rate-limiter trip on its verify
 * POST, and on nothing else it should not.
 *
 * Twice on 2026-12-04 the suite died at step B2 on
 * `POST …/rent-checkout/verify -> 429` with the product healthy (occurrence
 * records smoke-adjudication-bh-d6917b51-2026-12.md and
 * smoke-adjudication-bh-5317b6f0-2026-12.md).
 *
 * Proves:
 *   1. THE POLICY (scripts/lib/bounded-retry.mjs), driven with an injected
 *      clock and sleep: a 429 that clears is retried and announced; a status
 *      that never clears is handed back after a bounded number of tries and a
 *      bounded wait; a status the caller did not name retryable is never
 *      retried; Retry-After is honoured and capped.
 *   2. THE WIRING, read by walking the fixture's code with comments removed:
 *      the verify POST goes through the policy with the rate-limited-only
 *      predicate; the ledger GET goes through it with the transient
 *      predicate; and NO other mutating call in the fixture is inside a
 *      retry. The population is every `appFetch(` call in the file — a new
 *      one must be classified here or this fails.
 *   3. WHY 429-ONLY IS SAFE: the verify route's handler has no path that
 *      answers 429 itself, so a 429 can only be the limiter, before the
 *      handler ran.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";
import {
  isRateLimitedStatus,
  isTransientStatus,
  retryDelayMs,
  withBoundedRetry,
} from "../../scripts/lib/bounded-retry.mjs";

const src = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

function harness(statuses: Array<number | { status: number; retryAfter?: string }>) {
  let t = 0;
  let calls = 0;
  const slept: number[] = [];
  const announced: Array<{ status: number; retry: number; delayMs: number }> = [];
  const attempt = async () => {
    const next = statuses[Math.min(calls, statuses.length - 1)];
    calls += 1;
    return typeof next === "number" ? { status: next, retryAfter: null } : { status: next.status, retryAfter: next.retryAfter ?? null };
  };
  const opts = {
    now: () => t,
    random: () => 0.5, // jitter factor exactly 1.0
    sleep: async (ms: number) => { slept.push(ms); t += ms; },
    onRetry: (e: any) => announced.push({ status: e.status, retry: e.retry, delayMs: e.delayMs }),
  };
  return { attempt, opts, slept, announced, calls: () => calls };
}

describe("the predicates", () => {
  it("a mutation may retry 429 and nothing else", () => {
    expect(isRateLimitedStatus(429)).toBe(true);
    for (const s of [200, 201, 400, 401, 403, 404, 409, 422, 428, 430, 500, 502, 503, 504]) expect(isRateLimitedStatus(s), String(s)).toBe(false);
  });
  it("a read may retry 429 and 5xx, and no 4xx", () => {
    for (const s of [429, 500, 502, 503, 504, 599]) expect(isTransientStatus(s), String(s)).toBe(true);
    for (const s of [200, 400, 401, 403, 404, 409, 422, 600]) expect(isTransientStatus(s), String(s)).toBe(false);
  });
});

describe("withBoundedRetry", () => {
  it("a 429 that clears is retried once, announced, and the 200 is returned", async () => {
    const h = harness([429, 200]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 4, budgetMs: 60_000, ...h.opts });
    expect(out.res.status).toBe(200);
    expect(out).toMatchObject({ retries: 1, exhausted: false });
    expect(h.calls()).toBe(2);
    expect(h.announced).toEqual([{ status: 429, retry: 1, delayMs: 2000 }]);
    expect(h.slept).toEqual([2000]);
  });

  it("a first-try success makes one call and announces nothing", async () => {
    const h = harness([200]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 4, budgetMs: 60_000, ...h.opts });
    expect(out).toMatchObject({ retries: 0, waitedMs: 0, exhausted: false });
    expect(h.calls()).toBe(1);
    expect(h.announced).toEqual([]);
  });

  it("a 429 that never clears is handed back after exactly maxRetries retries — the caller still fails", async () => {
    const h = harness([429]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 4, budgetMs: 600_000, ...h.opts });
    expect(out.res.status).toBe(429);
    expect(out).toMatchObject({ retries: 4, exhausted: true });
    expect(h.calls()).toBe(5);
    expect(h.slept).toEqual([2000, 4000, 8000, 16000]);
  });

  it("the total-wait budget stops it even when retries remain", async () => {
    const h = harness([429]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 50, budgetMs: 10_000, ...h.opts });
    expect(out.exhausted).toBe(true);
    expect(out.res.status).toBe(429);
    // 2000 + 4000 fit in 10s; the next delay (8000) would overrun and is not taken.
    expect(h.slept).toEqual([2000, 4000]);
    expect(h.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
  });

  it.each([500, 502, 503, 400, 404, 409, 422])("a mutation's %i is returned at once — never retried", async (status) => {
    const h = harness([status, 200]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 4, budgetMs: 60_000, ...h.opts });
    expect(out.res.status).toBe(status);
    expect(out.retries).toBe(0);
    expect(h.calls()).toBe(1);
    expect(h.slept).toEqual([]);
  });

  it("a read's 503 is retried under the transient predicate", async () => {
    const h = harness([503, 429, 200]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isTransientStatus, maxRetries: 5, budgetMs: 60_000, ...h.opts });
    expect(out.res.status).toBe(200);
    expect(out.retries).toBe(2);
  });

  it("zero retries allowed means one call", async () => {
    const h = harness([429, 200]);
    const out = await withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 0, budgetMs: 60_000, ...h.opts });
    expect(out).toMatchObject({ retries: 0, exhausted: true });
    expect(h.calls()).toBe(1);
  });

  it("refuses to run without a predicate or with an unbounded budget", async () => {
    const h = harness([200]);
    await expect(withBoundedRetry(h.attempt, { maxRetries: 1, budgetMs: 1 } as any)).rejects.toThrow(/isRetryable/);
    await expect(withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: Infinity, budgetMs: 1 } as any)).rejects.toThrow(/maxRetries/);
    await expect(withBoundedRetry(h.attempt, { isRetryable: isRateLimitedStatus, maxRetries: 1, budgetMs: Infinity } as any)).rejects.toThrow(/budgetMs/);
    expect(h.calls()).toBe(0);
  });
});

describe("retryDelayMs", () => {
  const fixed = { random: () => 0.5, now: () => Date.parse("2026-12-04T12:00:00Z") };
  it("honours Retry-After in seconds and as a date, capped at 30s", () => {
    expect(retryDelayMs(0, "7", fixed)).toBe(7000);
    expect(retryDelayMs(0, "3600", fixed)).toBe(30_000);
    expect(retryDelayMs(0, "Fri, 04 Dec 2026 12:00:05 GMT", fixed)).toBe(5000);
  });
  it("falls back to capped exponential backoff when Retry-After is absent, zero, past or junk", () => {
    for (const ra of [null, undefined, "", "0", "-5", "soon", "Fri, 04 Dec 2026 11:00:00 GMT"]) {
      expect(retryDelayMs(0, ra as any, fixed), String(ra)).toBe(2000);
    }
    expect([0, 1, 2, 3, 4, 9].map((a) => retryDelayMs(a, null, fixed))).toEqual([2000, 4000, 8000, 16000, 20000, 20000]);
  });
  it("jitter stays within ±25%", () => {
    expect(retryDelayMs(0, null, { random: () => 0 })).toBe(1500);
    expect(retryDelayMs(0, null, { random: () => 0.999999 })).toBeLessThanOrEqual(2500);
  });
});

// ── The wiring ───────────────────────────────────────────────────────────────

const FIXTURE = "scripts/stripe-bh-smoke-fixture.mjs";

/** Every `appFetch(` call in the fixture, with the text of its argument list. */
function appFetchCalls(code: string): Array<{ at: number; args: string }> {
  const out: Array<{ at: number; args: string }> = [];
  const re = /\bappFetch\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) {
      const c = code[i];
      if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    out.push({ at: m.index, args: code.slice(m.index + m[0].length, i - 1) });
  }
  return out;
}

/** The text of `withBoundedRetry( … )` calls, as [start, end) spans with their argument text. */
function retrySpans(code: string): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  const re = /\bwithBoundedRetry\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) {
      const c = code[i];
      if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    out.push({ start: m.index, end: i, text: code.slice(m.index, i) });
  }
  return out;
}

describe("the fixture's wiring", () => {
  const code = stripComments(src(FIXTURE));
  const calls = appFetchCalls(code).filter((c) => !/^\s*path\s*,\s*init\s*=/.test(c.args)); // drop the declaration itself
  const spans = retrySpans(code);
  const inRetry = (at: number) => spans.find((s) => at > s.start && at < s.end);
  const isMutation = (args: string) => /method:\s*"(POST|PUT|PATCH|DELETE)"/.test(args);

  it("reads the whole population: every appFetch call, and both retry sites", () => {
    expect(calls.length).toBeGreaterThanOrEqual(9);
    expect(spans).toHaveLength(2);
    expect(calls.filter((c) => isMutation(c.args)).length).toBeGreaterThanOrEqual(6);
  });

  it("the verify POST is retried, on a rate-limited status only", () => {
    const span = spans.find((s) => /rent-checkout\/verify|method:\s*"POST"/.test(s.text));
    expect(span, "the verify POST is not inside withBoundedRetry").toBeDefined();
    expect(span!.text).toMatch(/isRetryable:\s*isRateLimitedStatus\b/);
    expect(span!.text).not.toMatch(/isTransientStatus/);
    expect(span!.text).toMatch(/maxRetries:\s*VERIFY_MAX_RETRIES/);
    expect(span!.text).toMatch(/budgetMs:\s*VERIFY_RETRY_BUDGET_MS/);
    expect(span!.text).toMatch(/onRetry:/);
    // and the path it posts to is the verify route
    const fn = code.slice(code.indexOf("async function verifyCase("), code.indexOf("async function verifyB1("));
    expect(fn).toMatch(/rent-checkout\/verify/);
    expect(fn).toMatch(/res\.status !== 200\) \{\s*fail\(/);
  });

  it("the retry budgets are small, finite numbers", () => {
    const num = (name: string) => Number((code.match(new RegExp(`const ${name} = ([0-9_]+);`)) ?? [])[1]?.replace(/_/g, ""));
    expect(num("VERIFY_MAX_RETRIES")).toBeGreaterThan(0);
    expect(num("VERIFY_MAX_RETRIES")).toBeLessThanOrEqual(5);
    expect(num("VERIFY_RETRY_BUDGET_MS")).toBeGreaterThan(0);
    expect(num("VERIFY_RETRY_BUDGET_MS")).toBeLessThanOrEqual(60_000);
  });

  it("the ledger GET keeps its transient-status retry", () => {
    const span = spans.find((s) => /isRetryable:\s*isTransientStatus\b/.test(s.text));
    expect(span).toBeDefined();
    const inside = calls.filter((c) => inRetry(c.at) === span);
    expect(inside).toHaveLength(1);
    expect(isMutation(inside[0].args)).toBe(false);
  });

  it("no other mutation is retried: exactly one mutating call sits inside a retry, and it is the verify POST", () => {
    const retried = calls.filter((c) => inRetry(c.at) && isMutation(c.args));
    expect(retried).toHaveLength(1);
    expect(inRetry(retried[0].at)!.text).toMatch(/isRateLimitedStatus/);
    for (const c of calls.filter((x) => isMutation(x.args) && !inRetry(x.at))) {
      expect(c.args, "an un-retried mutation must not be the verify route").not.toMatch(/rent-checkout\/verify/);
    }
    // the checkout mints in particular are never retried
    const mints = calls.filter((c) => /rent-checkout`/.test(c.args) && isMutation(c.args));
    expect(mints.length).toBeGreaterThanOrEqual(2);
    for (const c of mints) expect(inRetry(c.at), "a checkout mint is inside a retry").toBeUndefined();
  });
});

describe("why 429-only is safe for the verify POST", () => {
  it("the verify route's handler has no path that answers 429 itself", () => {
    const route = stripComments(src("server/routes-rent-ledger.ts"));
    const start = route.indexOf('app.post("/api/leases/:id/rent-checkout/verify"');
    expect(start).toBeGreaterThan(-1);
    const end = route.indexOf("app.", start + 10);
    const handler = route.slice(start, end);
    expect(handler.length).toBeGreaterThan(400);
    expect(handler).toMatch(/postRentCheckoutPayment\(/);
    expect(handler).not.toMatch(/429|limitExceeded|tooManyRequests/i);
  });
  it("and the posting rule reports a repeat as already_recorded", () => {
    expect(stripComments(src("server/services/rental/rentCollection.ts"))).toMatch(/already_recorded/);
  });
});
