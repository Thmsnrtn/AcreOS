/**
 * K8-1a parity harness — the lifecycle firehose dual-writes onto the
 * canonical event mesh, and the pair must agree field for field:
 *
 *   1. The mesh payload builder: firehose content verbatim, plus the
 *      parity keys (correlationId, broadcast: false suppression flag).
 *   2. recordLifecycleEvent: one call produces BOTH writes — same
 *      eventType, native orgId on the mesh event, one correlationId
 *      stamped on both stores, the caller's metadata intact on both.
 *   3. Failure independence: a firehose failure never blocks the mesh
 *      write and vice versa; recordLifecycleEvent never throws.
 *   4. The ws-bridge (Option C): a `broadcast: false` event persists and
 *      is acknowledged but produces ZERO live broadcasts; an unflagged
 *      event keeps today's behaviour (org broadcast + founder entry).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const HOIST = vi.hoisted(() => ({
  firehoseRows: [] as any[],
  firehoseThrows: false,
  meshPublishes: [] as any[],
  meshThrows: false,
  meshEvents: [] as any[],
  acked: [] as string[],
  subs: [] as any[],
}));

vi.mock("../../server/db", () => ({
  db: {
    insert: () => ({
      values: async (row: any) => {
        if (HOIST.firehoseThrows) throw new Error("firehose down");
        HOIST.firehoseRows.push(row);
        return [];
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => HOIST.subs,
      }),
    }),
  },
}));

vi.mock("../../server/services/eventMeshV12", () => ({
  eventMeshService: {
    publish: async (channel: string, eventType: string, payload: any, options: any) => {
      if (HOIST.meshThrows) throw new Error("mesh down");
      HOIST.meshPublishes.push({ channel, eventType, payload, options });
      return { eventId: "mesh-event-1" };
    },
    subscribe: async () => ({}),
    getUnprocessedEvents: async () => HOIST.meshEvents,
    acknowledge: async (eventId: string) => {
      HOIST.acked.push(eventId);
    },
    deadLetter: async () => {},
  },
}));

const WS = vi.hoisted(() => ({
  broadcastToOrg: vi.fn(),
  broadcast: vi.fn(),
}));
vi.mock("../../server/websocket", () => ({
  wsServer: { broadcastToOrg: WS.broadcastToOrg, broadcast: WS.broadcast },
}));

vi.mock("../../server/services/notificationDispatcher", () => ({
  notificationDispatcher: { dispatch: vi.fn(async () => {}) },
}));

import {
  buildLifecycleMeshPayload,
  LIFECYCLE_MESH_CHANNEL,
  recordLifecycleEvent,
} from "../../server/services/lifecycleEvents";
import { eventMeshDrain } from "../../server/services/eventMeshDrain";

const INPUT = {
  organizationId: 42,
  userId: "user_1",
  eventType: "onboarding.step_2_entered",
  stage: "onboarding" as const,
  metadata: { step: 2, via: "walk" },
  sourceTable: "organizations",
  sourceId: "42",
};

beforeEach(() => {
  HOIST.firehoseRows = [];
  HOIST.firehoseThrows = false;
  HOIST.meshPublishes = [];
  HOIST.meshThrows = false;
  HOIST.meshEvents = [];
  HOIST.acked = [];
  HOIST.subs = [];
  WS.broadcastToOrg.mockClear();
  WS.broadcast.mockClear();
});

describe("1 · the payload builder", () => {
  it("carries the firehose content field for field, plus the parity keys", () => {
    const payload = buildLifecycleMeshPayload(INPUT, "corr-1");
    expect(payload).toEqual({
      broadcast: false,
      correlationId: "corr-1",
      eventType: "onboarding.step_2_entered",
      stage: "onboarding",
      userId: "user_1",
      metadata: { step: 2, via: "walk" },
      sourceTable: "organizations",
      sourceId: "42",
    });
  });

  it("defaults absent optionals to null / {} exactly like the firehose row", () => {
    const payload = buildLifecycleMeshPayload({ eventType: "signup.created" }, "corr-2");
    expect(payload.stage).toBeNull();
    expect(payload.userId).toBeNull();
    expect(payload.metadata).toEqual({});
    expect(payload.sourceTable).toBeNull();
    expect(payload.sourceId).toBeNull();
  });
});

describe("2 · recordLifecycleEvent dual-write parity", () => {
  it("writes both stores with one correlationId and the native orgId", async () => {
    await recordLifecycleEvent(INPUT);

    expect(HOIST.firehoseRows).toHaveLength(1);
    expect(HOIST.meshPublishes).toHaveLength(1);

    const row = HOIST.firehoseRows[0];
    const mesh = HOIST.meshPublishes[0];

    expect(mesh.channel).toBe(LIFECYCLE_MESH_CHANNEL);
    expect(mesh.eventType).toBe(row.eventType);
    expect(mesh.options.orgId).toBe(42);
    expect(mesh.options.publisher).toBe("lifecycle-events");

    // One correlationId, stamped on both stores.
    expect(typeof row.metadata.correlationId).toBe("string");
    expect(mesh.payload.correlationId).toBe(row.metadata.correlationId);

    // The caller's metadata survives intact on both stores.
    expect(row.metadata.step).toBe(2);
    expect(row.metadata.via).toBe("walk");
    expect(mesh.payload.metadata).toEqual({ step: 2, via: "walk" });

    // Content parity on the shared fields.
    expect(mesh.payload.stage).toBe(row.stage);
    expect(mesh.payload.userId).toBe(row.userId);
    expect(mesh.payload.sourceTable).toBe(row.sourceTable);
    expect(mesh.payload.sourceId).toBe(row.sourceId);
    expect(mesh.payload.broadcast).toBe(false);
  });

  it("publishes org-less events with no orgId option", async () => {
    await recordLifecycleEvent({ eventType: "signup.created", metadata: {} });
    expect(HOIST.meshPublishes).toHaveLength(1);
    expect(HOIST.meshPublishes[0].options.orgId).toBeUndefined();
    expect(HOIST.firehoseRows[0].organizationId).toBeNull();
  });
});

describe("3 · failure independence", () => {
  it("a firehose failure does not block the mesh write, and never throws", async () => {
    HOIST.firehoseThrows = true;
    await expect(recordLifecycleEvent(INPUT)).resolves.toBeUndefined();
    expect(HOIST.firehoseRows).toHaveLength(0);
    expect(HOIST.meshPublishes).toHaveLength(1);
  });

  it("a mesh failure does not block the firehose write, and never throws", async () => {
    HOIST.meshThrows = true;
    await expect(recordLifecycleEvent(INPUT)).resolves.toBeUndefined();
    expect(HOIST.firehoseRows).toHaveLength(1);
    expect(HOIST.meshPublishes).toHaveLength(0);
  });
});

describe("4 · the ws-bridge honours the suppression flag", () => {
  const baseEvent = {
    channel: LIFECYCLE_MESH_CHANNEL,
    publisher: "lifecycle-events",
    priority: 5,
    createdAt: new Date(),
    retryCount: 0,
    maxRetries: 3,
  };

  it("a broadcast:false event is acked but produces zero live broadcasts", async () => {
    HOIST.subs = [{ subscriber: "ws-bridge", callbackType: "ws-bridge", isActive: true }];
    HOIST.meshEvents = [
      { ...baseEvent, eventId: "evt-suppressed", eventType: "signup.created", orgId: 42, payload: { broadcast: false, correlationId: "c1" } },
      { ...baseEvent, eventId: "evt-live", eventType: "deal:discovered", orgId: 42, payload: { deal: 1 } },
    ];

    const result = await eventMeshDrain.drain();

    expect(result.processed).toBe(2);
    expect(HOIST.acked).toEqual(["evt-suppressed", "evt-live"]);
    // Only the unflagged event broadcast — once to its org, once to founder.
    expect(WS.broadcastToOrg).toHaveBeenCalledTimes(1);
    expect(WS.broadcastToOrg.mock.calls[0][1]).toBe("event_mesh:deal:discovered");
    expect(WS.broadcast).toHaveBeenCalledTimes(1);
  });
});
