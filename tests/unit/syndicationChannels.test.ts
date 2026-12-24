/**
 * D7 syndication channel model — pure derivation logic.
 *
 * Pins the honesty rules: a channel whose posting account (the org's OWN —
 * founder decision 2026-10-20 #3) is not connected says so instead of
 * faking "synced"; manual-only channels say so; real sync errors surface;
 * counts come from syndicationTargets records. This used to pin which of
 * RangeMeridian's own env keys were missing.
 */
import { describe, it, expect } from "vitest";

// The service imports ../db (needs DATABASE_URL at module load in some
// environments) — mock it so the pure functions are testable in isolation.
import { vi } from "vitest";
vi.mock("../../server/db", () => ({ db: {} }));

import {
  deriveChannelView,
  countTargets,
  channelConnected,
  isKnownChannel,
} from "../../server/services/syndicationChannels";
import { PLATFORMS, channelCredentialStore } from "../../server/services/listingSyndication";

const landflip = PLATFORMS.landflip;
const craigslist = PLATFORMS.craigslist;

describe("isKnownChannel", () => {
  it("accepts catalog channels and rejects unknown ids", () => {
    expect(isKnownChannel("landflip")).toBe(true);
    expect(isKnownChannel("zillow")).toBe(false);
    expect(isKnownChannel("")).toBe(false);
  });
});

describe("channelConnected — the org's own account, never RangeMeridian env keys", () => {
  it("a portal is not connected while no own-account credentials resolve, whatever RangeMeridian's env holds", async () => {
    process.env.LANDFLIP_API_KEY = "platform-key";
    process.env.LANDFLIP_MEMBER_ID = "platform-member";
    try {
      expect(await channelConnected(7, landflip)).toBe(false);
    } finally {
      delete process.env.LANDFLIP_API_KEY;
      delete process.env.LANDFLIP_MEMBER_ID;
    }
  });

  it("a portal is connected once the org's own credentials resolve", async () => {
    const original = channelCredentialStore.resolve;
    channelCredentialStore.resolve = async (orgId) => (orgId === 7 ? { apiKey: "own", memberId: "own" } : null);
    try {
      expect(await channelConnected(7, landflip)).toBe(true);
      expect(await channelConnected(8, landflip)).toBe(false);
    } finally {
      channelCredentialStore.resolve = original;
    }
  });

  it("a channel needing no account is always connected", async () => {
    expect(await channelConnected(7, craigslist)).toBe(true);
  });
});

describe("deriveChannelView", () => {
  const counts = { published: 3, pending: 2 };

  it("no state row → disabled", () => {
    const v = deriveChannelView(landflip, undefined, counts, false);
    expect(v.syncStatus).toBe("disabled");
    expect(v.enabled).toBe(false);
    expect(v.pendingCount).toBe(0); // disabled channels don't count pending
    expect(v.listingsPublished).toBe(3);
  });

  it("enabled but not connected → error saying it posts on your own account, never synced", () => {
    const v = deriveChannelView(
      landflip,
      { enabled: true, lastSyncAt: null, lastSyncError: null },
      counts,
      false,
    );
    expect(v.syncStatus).toBe("error");
    expect(v.errorMessage).toMatch(/your own LandFlip account/);
  });

  it("enabled manual-only channel → pending with honest manual message", () => {
    const v = deriveChannelView(
      craigslist,
      { enabled: true, lastSyncAt: null, lastSyncError: null },
      counts,
      true,
    );
    expect(v.syncStatus).toBe("pending");
    expect(v.errorMessage).toMatch(/manual/i);
  });

  it("enabled + keyed + real sync error → error with the stored message", () => {
    const v = deriveChannelView(
      landflip,
      { enabled: true, lastSyncAt: new Date("2026-07-13T00:00:00Z"), lastSyncError: "HTTP 503 from LandFlip" },
      counts,
      true,
    );
    expect(v.syncStatus).toBe("error");
    expect(v.errorMessage).toBe("HTTP 503 from LandFlip");
  });

  it("enabled + keyed + pending listings → pending", () => {
    const v = deriveChannelView(
      landflip,
      { enabled: true, lastSyncAt: new Date("2026-07-13T00:00:00Z"), lastSyncError: null },
      { published: 3, pending: 2 },
      true,
    );
    expect(v.syncStatus).toBe("pending");
    expect(v.pendingCount).toBe(2);
  });

  it("enabled + keyed + everything live → synced", () => {
    const v = deriveChannelView(
      landflip,
      { enabled: true, lastSyncAt: new Date("2026-07-13T00:00:00Z"), lastSyncError: null },
      { published: 3, pending: 0 },
      true,
    );
    expect(v.syncStatus).toBe("synced");
    expect(v.lastSyncAt).toBe("2026-07-13T00:00:00.000Z");
  });

  it("enabled + keyed but never synced → pending, not synced", () => {
    const v = deriveChannelView(
      landflip,
      { enabled: true, lastSyncAt: null, lastSyncError: null },
      { published: 0, pending: 0 },
      true,
    );
    expect(v.syncStatus).toBe("pending");
  });
});

describe("countTargets", () => {
  it("published counts active targets on any listing; pending counts active listings not live", () => {
    const listings = [
      {
        status: "active",
        syndicationTargets: [{ platform: "landflip", status: "active" }],
      },
      {
        status: "active",
        syndicationTargets: [{ platform: "landflip", status: "failed" }],
      },
      {
        status: "active",
        syndicationTargets: null,
      },
      {
        // Sold listing: its target still counts as published history, but it
        // is no longer pending anywhere.
        status: "sold",
        syndicationTargets: [{ platform: "landflip", status: "active" }],
      },
    ] as any;

    const counts = countTargets(listings);
    expect(counts.get("landflip")).toEqual({ published: 2, pending: 2 });
    // A channel with no targets at all: nothing published, all active pending.
    expect(counts.get("land_com")).toEqual({ published: 0, pending: 3 });
  });

  it("pending counts `listed` listings like active ones; published still needs a real target record (L-DEF-1)", () => {
    const listings = [
      {
        // On the market on the operator's word, not yet live anywhere.
        status: "listed",
        syndicationTargets: null,
      },
      {
        // Listed, and genuinely live on landflip (a real target record).
        status: "listed",
        syndicationTargets: [{ platform: "landflip", status: "active" }],
      },
      {
        // A draft is not on the market: never pending.
        status: "draft",
        syndicationTargets: null,
      },
    ] as any;

    const counts = countTargets(listings);
    expect(counts.get("landflip")).toEqual({ published: 1, pending: 1 });
    expect(counts.get("craigslist")).toEqual({ published: 0, pending: 2 });
  });
});
