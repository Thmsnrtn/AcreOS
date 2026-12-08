/**
 * Team notification sender (Slack / Teams) — outbound request behaviour.
 *
 * `dispatchTeamEvent` posts to the webhook URL an org admin saved in
 * Settings → Integrations. Each delivery:
 *   - goes through the pinned client (`safePinnedPost`), the same one every
 *     customer webhook sender uses: the URL check and the send are one step,
 *     to the address the check resolved, and a URL it does not accept is
 *     recorded on the integration instead of being sent to;
 *   - does not follow redirects;
 *   - is bounded by the same 10s request timeout as the customer dispatcher;
 *   - never rejects, so the business operation that emitted the event
 *     (closing a deal, creating a lead or an offer) is unaffected.
 *
 * The URL check itself is the real one; only DNS, the database and the
 * socket (tests/helpers/pinnedNet.ts) are stubbed. `fetch` is stubbed too, to
 * prove it is never reached.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { pinnedNet } from "../helpers/pinnedNet";

vi.mock("node:http", async (o) => (await import("../helpers/pinnedNet")).mockHttpModule(await o()));
vi.mock("node:https", async (o) => (await import("../helpers/pinnedNet")).mockHttpModule(await o()));

const H = vi.hoisted(() => ({
  rows: [] as any[],
  updates: [] as Array<Record<string, unknown>>,
  selectThrows: false,
  lookup: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({
  default: { lookup: (...a: any[]) => H.lookup(...a) },
  lookup: (...a: any[]) => H.lookup(...a),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../server/storage", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          if (H.selectThrows) throw new Error("db unavailable");
          return H.rows;
        },
      }),
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => {
          H.updates.push(v);
        },
      }),
    }),
  },
}));

import { dispatchTeamEvent } from "../../server/services/teamWebhookDispatcher";

/** The customer webhook dispatcher's per-request bound. */
const TIMEOUT_MS = 10_000;

const fetchMock = vi.fn();

function integration(webhookUrl: string, provider = "slack") {
  return {
    id: 1,
    organizationId: 7,
    provider,
    webhookUrl,
    eventTypes: ["deal_closed"],
    isActive: true,
  };
}

const EVENT = { title: "Deal closed", body: "Deal #1 closed." };

function lastError(): unknown {
  const withError = H.updates.filter((u) => "lastError" in u);
  return withError.at(-1)?.lastError;
}

beforeEach(() => {
  H.rows = [];
  H.updates = [];
  H.selectThrows = false;
  H.lookup.mockReset();
  H.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  pinnedNet.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("dispatchTeamEvent — outbound URL check", () => {
  it("does not fetch a private-address URL and records why on the integration", async () => {
    H.rows = [integration("http://10.0.0.5/hook")];
    await expect(dispatchTeamEvent(7, "deal_closed", EVENT)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pinnedNet.calls).toEqual([]);
    expect(String(lastError())).toMatch(/^Webhook URL not accepted/);
  });

  it("does not fetch a hostname whose address resolves to a private range", async () => {
    H.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    H.rows = [integration("https://hooks.example.com/services/T/B/X")];
    await dispatchTeamEvent(7, "deal_closed", EVENT);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pinnedNet.calls).toEqual([]);
    expect(String(lastError())).toMatch(/^Webhook URL not accepted/);
  });

  it("does not fetch a non-http(s) URL", async () => {
    H.rows = [integration("file:///etc/hosts")];
    await dispatchTeamEvent(7, "deal_closed", EVENT);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pinnedNet.calls).toEqual([]);
  });

  it("delivers to a public URL at the checked address, with a timeout", async () => {
    pinnedNet.respond = () => ({ status: 200, body: "ok" });
    H.rows = [integration("https://hooks.example.com/services/T/B/X")];
    await dispatchTeamEvent(7, "deal_closed", EVENT);
    expect(pinnedNet.calls).toHaveLength(1);
    const c = pinnedNet.calls[0];
    expect(c.url).toBe("https://hooks.example.com/services/T/B/X");
    expect(c.connectedTo).toBe("93.184.216.34");
    expect(c.timeoutMs).toBe(TIMEOUT_MS);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(H.updates.at(-1)).toEqual(expect.objectContaining({ lastError: null }));
  });

  it("records a redirect response as an error and does not mark it delivered", async () => {
    pinnedNet.respond = () => ({ status: 302 });
    H.rows = [integration("https://hooks.example.com/services/T/B/X")];
    await dispatchTeamEvent(7, "deal_closed", EVENT);
    // One request: the redirect was reported, never followed.
    expect(pinnedNet.calls).toHaveLength(1);
    expect(String(lastError())).toMatch(/^HTTP 302/);
    expect(H.updates.some((u) => "lastDispatchedAt" in u)).toBe(false);
  });
});

describe("dispatchTeamEvent — a refused delivery says why", () => {
  it("records the status and the first 200 characters of the answer", async () => {
    pinnedNet.respond = () => ({ status: 404, body: "no_team" + "x".repeat(500) });
    H.rows = [integration("https://hooks.example.com/services/T/B/X")];
    await dispatchTeamEvent(7, "deal_closed", EVENT);
    const err = String(lastError());
    expect(err.startsWith("HTTP 404: no_team")).toBe(true);
    expect(err.length).toBe("HTTP 404: ".length + 200);
  });
});

describe("dispatchTeamEvent — request timeout", () => {
  it("aborts a request that does not answer within 10s and resolves with the timeout recorded", async () => {
    vi.useFakeTimers();
    pinnedNet.respond = () => ({ hang: true });
    H.rows = [integration("https://hooks.example.com/services/T/B/X")];
    let settled = false;
    const run = dispatchTeamEvent(7, "deal_closed", EVENT).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await run;
    expect(settled).toBe(true);
    expect(String(lastError())).toMatch(/^Timed out after 10s/);
  });
});

describe("dispatchTeamEvent — failures stay out of the caller's way", () => {
  it("resolves when the integration lookup fails", async () => {
    H.selectThrows = true;
    await expect(dispatchTeamEvent(7, "deal_closed", EVENT)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pinnedNet.calls).toEqual([]);
  });

  it("resolves when the request itself fails, and records the error", async () => {
    pinnedNet.respond = () => ({ error: "connect ECONNREFUSED" });
    H.rows = [integration("https://hooks.example.com/services/T/B/X", "teams")];
    await expect(dispatchTeamEvent(7, "deal_closed", EVENT)).resolves.toBeUndefined();
    expect(String(lastError())).toMatch(/ECONNREFUSED/);
  });
});
