/**
 * A burst-cap 429 is a speed limit, not a plan limit.
 *
 * The expensive-endpoint guard returns 429 LIMIT_EXCEEDED when one user fires
 * an expensive route faster than its per-minute cap. Every tier hits that cap,
 * and no upgrade lifts it. The client's 429 toast used to read every
 * LIMIT_EXCEEDED as a plan limit and offer "Upgrade" — selling the customer a
 * plan that does not fix what just happened to them, and never saying the one
 * thing that does: wait.
 *
 * The toast now says WHEN to retry, from the server's own wait value first,
 * then the Retry-After header, then "in a moment" — never an invented number.
 *
 * Behavioural: these tests drive the real `apiRequest` path with a stubbed
 * fetch and read what reached `toast`, so a toast rendered some other way
 * cannot pass by leaving the helper intact.
 *
 * MUTATION PROBES (each went RED):
 *   · delete the `if (burst) { … } else` branch in throwIfResNotOk → the
 *     burst toasts carry an action again ("no upgrade action" fails);
 *   · swap the order so Retry-After wins over retryAfterSeconds → the
 *     "server value first" case fails;
 *   · return "in 30 seconds" as a constant fallback → the "in a moment"
 *     case fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const toastSpy = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ toast: (...a: unknown[]) => toastSpy(...a) }));
vi.mock("@/lib/clientLogger", () => ({
  clientLogger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { apiRequest, burstCapRetryNotice } from "../../client/src/lib/queryClient";

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    ),
  );
}

async function lastToastFor(status: number, body: unknown, headers?: Record<string, string>) {
  respond(status, body, headers);
  await apiRequest("POST", "/api/ai/chat", { q: 1 }).catch(() => undefined);
  expect(toastSpy, "no toast was shown for the 429").toHaveBeenCalled();
  return toastSpy.mock.calls.at(-1)![0] as {
    title: string;
    description: string;
    action?: unknown;
  };
}

const burstBody = (details: Record<string, unknown>, top: Record<string, unknown> = {}) => ({
  error: "LIMIT_EXCEEDED",
  message: "You're sending requests faster than the burst cap.",
  statusCode: 429,
  docsUrl: "/help/article/expensive-endpoint-burst",
  details,
  ...top,
});

describe("a burst-cap 429 says when to retry and offers no upgrade", () => {
  beforeEach(() => {
    toastSpy.mockReset();
    vi.unstubAllGlobals();
  });

  it("kind: burst_cap → no upgrade action, uses the server's wait value", async () => {
    const t = await lastToastFor(429, burstBody({ retryAfterSeconds: 42 }, { kind: "burst_cap" }), {
      "Retry-After": "5",
    });
    expect(t.action, "a burst cap was offered an upgrade").toBeUndefined();
    expect(`${t.title} ${t.description}`).not.toMatch(/upgrade/i);
    expect(t.description).toContain("in 42 seconds");
  });

  it("the guard's reason: per_user_burst_cap is recognised too", async () => {
    const t = await lastToastFor(429, burstBody({ reason: "per_user_burst_cap", retryAfterSeconds: 7 }));
    expect(t.action).toBeUndefined();
    expect(t.description).toContain("in 7 seconds");
  });

  it("falls back to the Retry-After header when the body has no wait", async () => {
    const t = await lastToastFor(429, burstBody({ kind: "burst_cap" }), { "Retry-After": "90" });
    expect(t.action).toBeUndefined();
    expect(t.description).toContain("in about 2 minutes");
  });

  it("with neither, says 'in a moment' rather than inventing a number", async () => {
    const t = await lastToastFor(429, burstBody({ kind: "burst_cap" }));
    expect(t.action).toBeUndefined();
    expect(t.description).toContain("in a moment");
    expect(t.description).not.toMatch(/\d/);
  });

  it("a real plan-limit 429 still offers the upgrade (the rule is not 'never upsell')", async () => {
    const t = await lastToastFor(429, {
      error: "LIMIT_EXCEEDED",
      message: "Lead limit reached",
      statusCode: 429,
      details: { resourceType: "leads", currentTier: "free", currentLimit: 10, currentCount: 10 },
    });
    expect(t.action, "the plan-limit upsell lost its CTA").toBeDefined();
  });
});

describe("burstCapRetryNotice (pure)", () => {
  it("returns null for anything that is not a burst cap", () => {
    expect(burstCapRetryNotice({ details: { resourceType: "leads" } }, "10")).toBeNull();
    expect(burstCapRetryNotice(null, "10")).toBeNull();
  });
  it("ignores a non-positive or non-numeric server value and uses the header", () => {
    expect(burstCapRetryNotice({ kind: "burst_cap", retryAfterSeconds: 0 }, "3")!.description)
      .toContain("in 3 seconds");
    expect(burstCapRetryNotice({ kind: "burst_cap", retryAfterSeconds: "x" }, null)!.description)
      .toContain("in a moment");
  });
  it("reads an HTTP-date Retry-After", () => {
    const at = new Date(Date.now() + 20_000).toUTCString();
    expect(burstCapRetryNotice({ kind: "burst_cap" }, at)!.description).toMatch(/in (1\d|20) seconds/);
  });
});
