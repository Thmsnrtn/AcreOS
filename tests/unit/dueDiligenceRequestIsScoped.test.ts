/**
 * Census slice 29 — a due-diligence dossier is only ever requested for a
 * property of the calling organization, and never reported unless written.
 *
 * Measured on main 804abc17a before the change: requestDossier inserted a
 * dossier for whatever `propertyId` it was handed. Both request doors —
 * /api/due-diligence/request/:propertyId and /api/ai/due-diligence/request —
 * passed a caller-supplied id straight through, so a dossier could be queued
 * against a property id outside the org.
 *
 * The real requestDossier runs here over a faked db.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  owned: [] as unknown[],
  inserted: [] as unknown[],
  insertReturns: [{ id: 77 }] as unknown[],
  propertyWhere: null as unknown,
  events: 0,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/services/data-source-broker", () => ({ DataSourceBroker: class {} }));
vi.mock("../../server/db", async () => {
  const schema = await import("@shared/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: (w: unknown) => {
            if (table === schema.properties) h.propertyWhere = w;
            return { limit: async () => (table === schema.properties ? h.owned : []) };
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: (v: unknown) => {
          if (table === schema.agentEvents) {
            h.events += 1;
            return Promise.resolve();
          }
          h.inserted.push(v);
          return { returning: async () => h.insertReturns };
        },
      }),
    },
  };
});

import {
  dueDiligencePodService,
  DueDiligenceNotInOrgError,
} from "../../server/services/dueDiligencePods";
import { DueDiligenceNotInOrgError as FromRefusals } from "../../server/services/dueDiligenceRefusals";

beforeEach(() => {
  h.owned = [];
  h.inserted = [];
  h.insertReturns = [{ id: 77 }];
  h.propertyWhere = null;
  h.events = 0;
});

describe("requestDossier", () => {
  it("a property outside the org is refused as a Property, and nothing is written", async () => {
    const err = await dueDiligencePodService.requestDossier(42, 9001, "normal").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DueDiligenceNotInOrgError);
    expect((err as DueDiligenceNotInOrgError).what).toBe("Property");
    expect((err as DueDiligenceNotInOrgError).id).toBe(9001);
    expect(h.inserted).toHaveLength(0);
    expect(h.events).toBe(0);
    // vacuity: the ownership read ran, against the properties table.
    expect(h.propertyWhere).not.toBeNull();
  });

  it("the ownership read names the organization", async () => {
    await dueDiligencePodService.requestDossier(42, 9001, "normal").catch(() => undefined);
    // Drizzle's and(eq(id), eq(organizationId)) — the org column must be in it.
    const text = JSON.stringify(h.propertyWhere, (_k, v) =>
      typeof v === "object" && v && "name" in v && typeof v.name === "string" ? `col:${v.name}` : v,
    );
    expect(text).toContain("col:organization_id");
    expect(text).toContain("col:id");
  });

  it("an owned property is queued for this org and returned", async () => {
    h.owned = [{ id: 5 }];
    const dossier = await dueDiligencePodService.requestDossier(42, 5, "high");
    expect(dossier).toEqual({ id: 77 });
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]).toMatchObject({ organizationId: 42, propertyId: 5, priority: "high", status: "queued" });
    expect(h.events).toBe(1);
  });

  it("an insert that returns no row is a fault, never a reported dossier", async () => {
    h.owned = [{ id: 5 }];
    h.insertReturns = [];
    await expect(dueDiligencePodService.requestDossier(42, 5)).rejects.toThrow(/returned no row/);
    expect(h.events).toBe(0);
  });

  it("the service re-exports the db-free refusal class, not a copy", () => {
    expect(DueDiligenceNotInOrgError).toBe(FromRefusals);
  });
});
