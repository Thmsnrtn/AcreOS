/**
 * Opening pages is not something to be told off for (staging walk, 2026-12-21).
 *
 * A read the rate limiter refused raised "Slow down — You're moving too fast".
 * A refused READ now waits as long as the server asked and is fetched again,
 * with no toast; a refused ACTION still says it did not go through, and is
 * never sent twice. Driven through the app's own QueryClient, its default
 * fetcher and a stubbed fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MutationObserver, QueryObserver } from "@tanstack/react-query";

const T = vi.hoisted(() => ({ toasts: [] as Array<{ title?: string; description?: string }> }));
vi.mock("@/hooks/use-toast", () => ({ toast: (t: { title?: string; description?: string }) => T.toasts.push(t) }));
vi.mock("@/lib/clientLogger", () => ({ clientLogger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { apiRequest, queryClient } from "../../client/src/lib/queryClient";
import { getErrorMessage, getErrorTitle, refusalMessage } from "../../client/src/lib/error-utils";
import { rateLimitedCopy } from "../../client/src/components/query-error-state";

const SCOLDING = /slow down|too fast|too many|faster than|refreshes/i;
const LIMITER = { message: "Too many requests. Please slow down and try again shortly." };
const BURST = { error: "LIMIT_EXCEEDED", message: "You're sending today requests faster than the burst cap (10/minute). Wait 12s.", statusCode: 429, details: { reason: "per_user_burst_cap", retryAfterSeconds: 12 } };

let calls = 0;
/** Answers 429 `refusals` times, then 200. */
function server(refusals: number, body: unknown = LIMITER, wait: string | null = "12") {
  calls = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    calls += 1;
    return calls <= refusals
      ? new Response(JSON.stringify(body), { status: 429, headers: wait ? { "Retry-After": wait } : {} })
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  }));
}
const watch = (key: string) => {
  const observer = new QueryObserver(queryClient, { queryKey: [key] });
  return { observer, stop: observer.subscribe(() => undefined) };
};

beforeEach(() => {
  vi.useFakeTimers();
  T.toasts.length = 0;
  queryClient.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a read the rate limiter refused", () => {
  for (const [name, body] of [["per-user limiter", LIMITER], ["burst cap", BURST]] as const) {
    it(`${name}: no toast, waits the server's 12 seconds, then loads`, async () => {
      server(1, body);
      const { observer, stop } = watch(`/api/quiet-${name}`);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(calls, "it asked again before the wait was over").toBe(1);
      expect(observer.getCurrentResult().isError, "the page can say it has not loaded").toBe(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(calls).toBe(2);
      expect(observer.getCurrentResult().data).toEqual({ ok: true });
      expect(T.toasts).toEqual([]);
      stop();
    });
  }

  it("stops after three quiet tries, and never asks for a page nobody has open", async () => {
    server(99);
    const open = watch("/api/quiet-forever");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toBe(4);
    open.stop();

    server(99);
    const left = watch("/api/quiet-left");
    await vi.advanceTimersByTimeAsync(100);
    left.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toBe(1);
    expect(T.toasts).toEqual([]);
  });

  it("a server fault still says so", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const { stop } = watch("/api/broken");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(T.toasts.length).toBeGreaterThan(0);
    stop();
  });
});

describe("an action the rate limiter refused", () => {
  for (const [name, body] of [["per-user limiter", LIMITER], ["burst cap", BURST]] as const) {
    it(`${name}: says it did not go through, fails, and is sent once`, async () => {
      server(1, body);
      const onSuccess = vi.fn();
      const m = new MutationObserver(queryClient, { mutationFn: () => apiRequest("POST", "/api/leads", { a: 1 }), onSuccess });
      const result = m.mutate(undefined).then(() => "succeeded", (e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(onSuccess).not.toHaveBeenCalled();
      expect(calls).toBe(1);
      const shown = T.toasts.at(-1)!;
      expect(shown.title).toBe("That didn't go through");
      expect(shown.description).toContain("in 12 seconds");
      for (const t of T.toasts) expect(`${t.title} ${t.description}`).not.toMatch(SCOLDING);
      // The words a page's own handler or inline error would use.
      for (const words of [getErrorTitle(error), getErrorMessage(error), refusalMessage(error), rateLimitedCopy(error as Error)]) {
        expect(words).not.toMatch(SCOLDING);
      }
    });
  }
});
