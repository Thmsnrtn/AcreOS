// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
/**
 * One mapping from a failed load to what the customer is told. A 429 means the
 * server ANSWERED: it must never be described as "can't reach our servers", and
 * a plan cap (also a 429) is not a rate limit.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ApiError, retryAfterSecondsFrom } from "../../client/src/lib/queryClient";
import { QueryErrorState } from "../../client/src/components/query-error-state";

const render = async (error: Error | null) => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(<QueryErrorState error={error} onRetry={() => {}} testId="e" />));
  const out = { title: el.querySelector('[data-testid="e-title"]')?.textContent ?? "", description: el.querySelector('[data-testid="e-description"]')?.textContent ?? "" };
  await act(async () => root.unmount());
  el.remove();
  return out;
};
const h = (o: Record<string, string>) => new Headers(o);

describe("Retry-After is read from the response, never guessed", () => {
  it("reads Retry-After", () => expect(retryAfterSecondsFrom(h({ "Retry-After": "12" }))).toBe(12));
  it("reads a delta RateLimit-Reset", () => expect(retryAfterSecondsFrom(h({ "RateLimit-Reset": "30" }))).toBe(30));
  it("reads an epoch X-RateLimit-Reset against now", () => {
    const now = 2_000_000_000_000;
    expect(retryAfterSecondsFrom(h({ "X-RateLimit-Reset": String(2_000_000_000 + 9) }), now)).toBe(9);
  });
  it("names nothing -> null", () => {
    expect(retryAfterSecondsFrom(h({}))).toBeNull();
    expect(retryAfterSecondsFrom(h({ "Retry-After": "soon" }))).toBeNull();
    expect(retryAfterSecondsFrom(null)).toBeNull();
  });
});

describe("QueryErrorState: each failure says what is true", () => {
  it("429 + Retry-After: names the wait, does not say it cannot reach us", async () => {
    const r = await render(new ApiError(429, "Too many requests", null, 17));
    // 2026-12-21: the wording scolded a person for opening pages ("Slow down", "Too many refreshes").
    expect(r.description).toContain("This hasn't loaded yet. Try again in 17 seconds");
    expect(r.description).not.toMatch(/can't reach/i);
    expect(r.title).not.toBe("Offline");
  });
  it("429 with no header: says so without inventing a number", async () => {
    const r = await render(new ApiError(429, "Too many requests", null));
    expect(r.description).toContain("Try again in a moment");
    expect(r.description).not.toMatch(/\d+ seconds?/);
  });
  it("1 second is singular", async () => {
    expect((await render(new ApiError(429, "x", null, 1))).description).toContain("1 second.");
  });
  it("a plan cap (429 with the plan-limit code) is not a rate limit", async () => {
    const r = await render(new ApiError(429, "You have reached your lead limit", { error: "PLAN_LIMIT_REACHED", message: "You have reached your lead limit" } as never));
    expect(r.description).not.toContain("hasn't loaded yet");
    expect(r.title).toBe("Not available on your plan");
  });
  it("403: access, not connectivity", async () => {
    const r = await render(new ApiError(403, "Forbidden", null));
    expect(r.title).toBe("Access restricted");
    expect(r.description).not.toMatch(/can't reach/i);
  });
  it("5xx: servers had a problem", async () => {
    const r = await render(new ApiError(503, "Service unavailable", null));
    expect(r.title).toBe("We're having a moment");
  });
  it("network failure: this is the only one that says we cannot reach", async () => {
    const r = await render(new Error("Failed to fetch"));
    expect(r.description).toMatch(/can't reach/i);
  });
});
