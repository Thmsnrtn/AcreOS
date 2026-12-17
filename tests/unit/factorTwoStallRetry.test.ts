import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CLERK_FACTOR_TWO_RETRY_BACKOFF_MS,
  FACTOR_TWO_RETRY_TIMEOUT_ALLOWANCE_MS,
  FACTOR_TWO_STALL_MARKER,
  MAX_FACTOR_TWO_STALL_RETRIES,
  factorTwoStallMarker,
  isParkedAtFactorTwo,
  withFactorTwoStallRetries,
} from "../helpers/factorTwoStallRetry";

const STALLED = "https://acreos-staging.fly.dev/auth#/factor-two";
const BACKOFF = `backoff:${CLERK_FACTOR_TWO_RETRY_BACKOFF_MS}`;

function harness(urlAfterFailure: string) {
  const events: string[] = [];
  const hooks = {
    currentUrl: () => urlAfterFailure,
    onRetry: ({ url, retryNumber }: { url: string; retryNumber: number }) => {
      events.push(`retry${retryNumber}:${url}`);
    },
    resetForRetry: async () => {
      events.push("reset");
    },
    // C2: the backoff before each retry is recorded, not slept.
    backoff: async (ms: number) => {
      events.push(`backoff:${ms}`);
    },
  };
  return { events, hooks };
}

describe("isParkedAtFactorTwo", () => {
  it("recognises the sign-in page parked on the factor-two step", () => {
    expect(isParkedAtFactorTwo(STALLED)).toBe(true);
    expect(isParkedAtFactorTwo("https://acreos-staging.fly.dev/auth/#/factor-two")).toBe(true);
    expect(isParkedAtFactorTwo("https://acreos-staging.fly.dev/auth#/factor-two?x=1")).toBe(true);
  });

  it("does not match any other place a sign-in can fail", () => {
    for (const url of [
      "https://acreos-staging.fly.dev/auth",
      "https://acreos-staging.fly.dev/auth#/factor-one",
      "https://acreos-staging.fly.dev/auth#/factor-two-extra",
      "https://acreos-staging.fly.dev/today#/factor-two",
      "https://acreos-staging.fly.dev/authorize#/factor-two",
      "https://acreos-staging.fly.dev/today",
      "about:blank",
      "not a url",
      "",
    ]) {
      expect(isParkedAtFactorTwo(url), url).toBe(false);
    }
  });
});

describe("withFactorTwoStallRetries", () => {
  it("the retry budget is bounded at two retries (three attempts in total)", () => {
    expect(MAX_FACTOR_TWO_STALL_RETRIES).toBe(2);
  });

  it("runs once and announces nothing when the first attempt succeeds", async () => {
    const { events, hooks } = harness(STALLED);
    let calls = 0;
    const result = await withFactorTwoStallRetries(async () => {
      calls += 1;
      return "signed-in";
    }, hooks);
    expect(result).toBe("signed-in");
    expect(calls).toBe(1);
    expect(events).toEqual([]);
  });

  it("retries once, after announcing and resetting, when parked at factor-two", async () => {
    const { events, hooks } = harness(STALLED);
    let calls = 0;
    const result = await withFactorTwoStallRetries(async () => {
      calls += 1;
      events.push(`attempt:${calls}`);
      if (calls === 1) {
        throw new Error("stalled");
      }
      return "signed-in";
    }, hooks);
    expect(result).toBe("signed-in");
    expect(calls).toBe(2);
    expect(events).toEqual(["attempt:1", `retry1:${STALLED}`, "reset", BACKOFF, "attempt:2"]);
  });

  it("retries a second time when the first retry stalls at factor-two as well", async () => {
    const { events, hooks } = harness(STALLED);
    let calls = 0;
    const result = await withFactorTwoStallRetries(async () => {
      calls += 1;
      events.push(`attempt:${calls}`);
      if (calls <= 2) {
        throw new Error(`stalled ${calls}`);
      }
      return "signed-in";
    }, hooks);
    expect(result).toBe("signed-in");
    expect(calls).toBe(3);
    expect(events).toEqual([
      "attempt:1",
      `retry1:${STALLED}`,
      "reset",
      BACKOFF,
      "attempt:2",
      `retry2:${STALLED}`,
      "reset",
      BACKOFF,
      "attempt:3",
    ]);
  });

  it("a stall on the final retry is a real failure: the last error propagates and there is no fourth attempt", async () => {
    const { events, hooks } = harness(STALLED);
    let calls = 0;
    await expect(
      withFactorTwoStallRetries(async () => {
        calls += 1;
        throw new Error(`stalled ${calls}`);
      }, hooks),
    ).rejects.toThrow("stalled 3");
    expect(calls).toBe(3);
    // Two backoffs for two retries — none after the final attempt.
    expect(events).toEqual([`retry1:${STALLED}`, "reset", BACKOFF, `retry2:${STALLED}`, "reset", BACKOFF]);
  });

  it("does not retry a failure anywhere other than the factor-two step", async () => {
    for (const url of [
      "https://acreos-staging.fly.dev/auth",
      "https://acreos-staging.fly.dev/auth#/factor-one",
      "https://acreos-staging.fly.dev/today",
    ]) {
      const { events, hooks } = harness(url);
      let calls = 0;
      await expect(
        withFactorTwoStallRetries(async () => {
          calls += 1;
          throw new Error("wrong password");
        }, hooks),
      ).rejects.toThrow("wrong password");
      expect(calls, url).toBe(1);
      expect(events, url).toEqual([]);
    }
  });
});

describe("factor-two retry backoff (C2)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is one named constant in the 30–60 s band the desk spec set", () => {
    expect(CLERK_FACTOR_TWO_RETRY_BACKOFF_MS).toBeGreaterThanOrEqual(30_000);
    expect(CLERK_FACTOR_TWO_RETRY_BACKOFF_MS).toBeLessThanOrEqual(60_000);
  });

  it("without an injected backoff, a retry really waits the named delay on a timer before the next attempt", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const done = withFactorTwoStallRetries(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("stalled");
        return "signed-in";
      },
      { currentUrl: () => STALLED, onRetry: () => {}, resetForRetry: async () => {} },
    );
    await vi.advanceTimersByTimeAsync(CLERK_FACTOR_TWO_RETRY_BACKOFF_MS - 1);
    expect(calls, "the retry must not start before the backoff has elapsed").toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toBe("signed-in");
    expect(calls).toBe(2);
  });

  it("the smoke configs' timeout allowance covers every retry's backoff", () => {
    expect(FACTOR_TWO_RETRY_TIMEOUT_ALLOWANCE_MS).toBeGreaterThanOrEqual(
      MAX_FACTOR_TWO_STALL_RETRIES * CLERK_FACTOR_TWO_RETRY_BACKOFF_MS,
    );
  });
});

describe("factorTwoStallMarker", () => {
  it("carries the countable marker, the caller, the stalled URL and the retry number", () => {
    const line = factorTwoStallMarker("clerk-signin-smoke", STALLED, 2);
    expect(line).toContain(`[${FACTOR_TWO_STALL_MARKER}]`);
    expect(line).toContain("clerk-signin-smoke");
    expect(line).toContain(STALLED);
    expect(line).toContain(`retry 2 of ${MAX_FACTOR_TWO_STALL_RETRIES}`);
  });
});
