import { describe, it, expect } from "vitest";
import {
  FACTOR_TWO_STALL_MARKER,
  MAX_FACTOR_TWO_STALL_RETRIES,
  factorTwoStallMarker,
  isParkedAtFactorTwo,
  withFactorTwoStallRetries,
} from "../helpers/factorTwoStallRetry";

const STALLED = "https://acreos-staging.fly.dev/auth#/factor-two";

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
    expect(events).toEqual(["attempt:1", `retry1:${STALLED}`, "reset", "attempt:2"]);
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
      "attempt:2",
      `retry2:${STALLED}`,
      "reset",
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
    expect(events).toEqual([`retry1:${STALLED}`, "reset", `retry2:${STALLED}`, "reset"]);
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

describe("factorTwoStallMarker", () => {
  it("carries the countable marker, the caller, the stalled URL and the retry number", () => {
    const line = factorTwoStallMarker("clerk-signin-smoke", STALLED, 2);
    expect(line).toContain(`[${FACTOR_TWO_STALL_MARKER}]`);
    expect(line).toContain("clerk-signin-smoke");
    expect(line).toContain(STALLED);
    expect(line).toContain(`retry 2 of ${MAX_FACTOR_TWO_STALL_RETRIES}`);
  });
});
