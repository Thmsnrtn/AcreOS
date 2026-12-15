/**
 * Census slice 7 (tests/unit/caughtErrorText.baseline.json): five catches in
 * server/routes-deals.ts answered a throw with its own text as a 400 —
 * `Errors.badRequest(res, err.message || "Failed to …")` — so a missing
 * template, a database driver's message and a handoff refusal all became the
 * response body, and a server fault was reported as the caller's mistake.
 *
 * Now:
 * - the due-diligence repository and the handoff service name a missing
 *   template / property / deal / checklist / item / handoff with a typed
 *   ChecklistTargetNotFoundError, answered 404 BY CLASS — a plain Error with
 *   the same text is a logged 500;
 * - an open-items handoff completion is a typed HandoffIncompleteError,
 *   answered 400 with fixed copy and the open items' labels as details (no
 *   new census site, typed or raw);
 * - every other fault goes through answerWriteFailure (request-shaped database
 *   failure → 400 fixed copy, anything else → 500 with no host text);
 * - `POST /api/deals/:id/checklist` refuses a templateId that is not a positive
 *   integer with 400 invalid_fields before calling storage;
 * - D-7a: both checklist-item toggles used to `map` over the items and save
 *   the result, so an item id that matched nothing answered 200 with nothing
 *   changed. The REAL repository method and the REAL handoff service now refuse
 *   before writing.
 *
 * Two layers: the route layer drives registerDealRoutes with storage and the
 * handoff service faked; the D-7a layer runs the real implementations against
 * a faked database. 500 assertions run under NODE_ENV=production, where
 * Errors.internal deliberately stops echoing the message.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { DEAL_STATUSES } from "../../shared/lifecycle/pipeline-status";

const SENTINEL = 'SENTINEL-thrown-text relation "deal_checklists" at db.internal:5432';
const LEAK = /SENTINEL|deal_checklists|db\.internal|Failed query|invalid input syntax/;

const h = vi.hoisted(() => ({
  fault: null as unknown,
  storage: {
    getDeal: vi.fn(async (orgId: number, id: number) => (orgId === 42 && id === 4 ? { id: 4, organizationId: 42, status: null } : undefined)),
    getProperty: vi.fn(async () => ({ id: 9, organizationId: 42 })),
    getDueDiligenceTemplate: vi.fn(async () => ({ id: 3, organizationId: 42 })),
    getDealChecklist: vi.fn(async () => ({ id: 1, items: [] })),
    applyTemplateToProperty: vi.fn(async (): Promise<unknown> => []),
    applyChecklistTemplateToDeal: vi.fn(async (): Promise<unknown> => ({ id: 1, items: [] })),
    updateDealChecklistItem: vi.fn(async (): Promise<unknown> => ({ id: 1, items: [] })),
    updateDeal: vi.fn(async (): Promise<unknown> => ({ id: 4, status: "x" })),
    checkStageGate: vi.fn(async () => ({ canAdvance: true, incompleteItems: [] })),
  },
  handoff: {
    getAllHandoffs: vi.fn(),
    getHandoffsForDeal: vi.fn(),
    initiateHandoff: vi.fn(),
    updateHandoffChecklist: vi.fn(async (): Promise<unknown> => ({ id: "h1" })),
    completeHandoff: vi.fn(async (): Promise<unknown> => ({ id: "h1" })),
  },
  // The faked database the REAL handoff service reads (D-7a layer).
  dbRows: [] as unknown[],
  dbWrites: 0,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _r: unknown, n: () => void) => {
    req.user = { id: "user-a" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _r: unknown, n: () => void) => {
    req.organization = { id: 42 };
    n();
  },
}));
vi.mock("../../server/storage", () => ({ storage: h.storage }));
vi.mock("../../server/services/closingEvidence", () => ({
  fraudGateRefusal: vi.fn(async () => null),
  sealWireAttestation: vi.fn(() => null),
  stampWireConfirmation: vi.fn(async () => undefined),
  withdrawWireConfirmation: vi.fn(async () => undefined),
}));
vi.mock("../../server/db", () => {
  const chain = (result: () => Promise<unknown>): any =>
    new Proxy(function () {} as unknown as object, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej);
        return () => chain(result);
      },
    });
  return {
    db: {
      select: () => chain(async () => h.dbRows),
      insert: () => chain(async () => { h.dbWrites += 1; return []; }),
      update: () => chain(async () => { h.dbWrites += 1; return []; }),
    },
    withTransaction: async (fn: (tx: unknown) => unknown) => fn({}),
  };
});
vi.mock("../../server/services/leadScoring", () => ({ leadScoringService: {} }));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: vi.fn() }));
vi.mock("../../server/services/usury", () => ({ checkUsury: vi.fn() }));
vi.mock("../../server/services/dealHandoffService", () => h.handoff);

import { registerDealRoutes } from "../../server/routes-deals";
import { ChecklistTargetNotFoundError, HandoffIncompleteError } from "../../server/storage/checklistErrors";

let app: express.Express;
beforeAll(() => {
  app = express();
  app.use(express.json());
  registerDealRoutes(app);
});
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  for (const fn of [...Object.values(h.storage), ...Object.values(h.handoff)]) (fn as ReturnType<typeof vi.fn>).mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const dbFault = () => Object.assign(new Error(SENTINEL), { code: "XX000" });
const malformed = () => Object.assign(new Error(SENTINEL), { code: "22P02" });

function expectNoLeak(body: unknown) {
  expect(JSON.stringify(body)).not.toMatch(LEAK);
}

describe("POST /api/properties/:id/due-diligence/apply-template", () => {
  const url = "/api/properties/9/due-diligence/apply-template";

  it("a template that vanished after the route's check is 404 by class", async () => {
    h.storage.applyTemplateToProperty.mockRejectedValueOnce(new ChecklistTargetNotFoundError("Template"));
    const res = await request(app).post(url).send({ templateId: 3 });
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/Template/);
  });

  it("a database fault is 500 without its text (was a 400 carrying it)", async () => {
    h.storage.applyTemplateToProperty.mockRejectedValueOnce(dbFault());
    const res = await request(app).post(url).send({ templateId: 3 });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("a request-shaped database failure (22P02) is 400 with fixed copy", async () => {
    h.storage.applyTemplateToProperty.mockRejectedValueOnce(malformed());
    const res = await request(app).post(url).send({ templateId: 3 });
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_value");
    expectNoLeak(res.body);
  });
});

describe("POST /api/deals/:id/checklist", () => {
  const url = "/api/deals/4/checklist";

  it.each([["abc"], [1.5], [0], [-2], [null], [undefined]])(
    "refuses templateId %j with 400 invalid_fields before calling storage",
    async (templateId) => {
      const res = await request(app).post(url).send({ templateId });
      expect(res.status).toBe(400);
      expect(res.body.details?.reason).toBe("invalid_fields");
      expect(h.storage.applyChecklistTemplateToDeal).not.toHaveBeenCalled();
    },
  );

  it("applies a positive integer templateId", async () => {
    const res = await request(app).post(url).send({ templateId: 3 });
    expect(res.status).toBe(201);
    expect(h.storage.applyChecklistTemplateToDeal).toHaveBeenCalledWith(42, 4, 3);
  });

  it("a template missing from the org is 404 by class", async () => {
    h.storage.applyChecklistTemplateToDeal.mockRejectedValueOnce(new ChecklistTargetNotFoundError("Template"));
    const res = await request(app).post(url).send({ templateId: 3 });
    expect(res.status).toBe(404);
  });

  it("a database fault is 500 without its text", async () => {
    h.storage.applyChecklistTemplateToDeal.mockRejectedValueOnce(dbFault());
    const res = await request(app).post(url).send({ templateId: 3 });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("PATCH /api/deals/:id/checklist/items/:itemId", () => {
  const url = "/api/deals/4/checklist/items/zzz";

  it("an item the checklist does not carry is 404 by class (D-7a)", async () => {
    h.storage.updateDealChecklistItem.mockRejectedValueOnce(new ChecklistTargetNotFoundError("Checklist item"));
    const res = await request(app).patch(url).send({ documentUrl: "https://example.test/d.pdf" });
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/Checklist item/);
  });

  it("does NOT match a plain Error by its text: 'Checklist not found for this deal' is a 500", async () => {
    h.storage.updateDealChecklistItem.mockRejectedValueOnce(new Error("Checklist not found for this deal"));
    const res = await request(app).patch(url).send({ documentUrl: "https://example.test/d.pdf" });
    expect(res.status).toBe(500);
  });

  it("a database fault is 500 without its text", async () => {
    h.storage.updateDealChecklistItem.mockRejectedValueOnce(dbFault());
    const res = await request(app).patch(url).send({ documentUrl: "https://example.test/d.pdf" });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("PATCH /api/deals/:id/stage", () => {
  const url = "/api/deals/4/stage";
  const stage = DEAL_STATUSES[0];

  it("a database fault is 500 without its text (was a 400 carrying it)", async () => {
    h.storage.updateDeal.mockRejectedValueOnce(dbFault());
    const res = await request(app).patch(url).send({ stage, force: true });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("a request-shaped database failure is 400 with fixed copy", async () => {
    h.storage.updateDeal.mockRejectedValueOnce(malformed());
    const res = await request(app).patch(url).send({ stage, force: true });
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_value");
    expectNoLeak(res.body);
  });
});

describe("the handoff routes", () => {
  it("toggle: an unknown handoff or item is 404 by class (D-7a)", async () => {
    h.handoff.updateHandoffChecklist.mockRejectedValueOnce(new ChecklistTargetNotFoundError("Checklist item"));
    const res = await request(app).patch("/api/deals/handoffs/h1/checklist/nope").send({ completed: true });
    expect(res.status).toBe(404);
  });

  it("toggle: a database fault is 500 without its text", async () => {
    h.handoff.updateHandoffChecklist.mockRejectedValueOnce(dbFault());
    const res = await request(app).patch("/api/deals/handoffs/h1/checklist/i1").send({ completed: true });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("complete: open required items are a 400 with fixed copy and the open labels", async () => {
    h.handoff.completeHandoff.mockRejectedValueOnce(new HandoffIncompleteError(["Walk the parcel", "Send docs"]));
    const res = await request(app).post("/api/deals/handoffs/h1/complete").send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("This handoff can't be completed yet: required checklist items are still open.");
    expect(res.body.details?.incompleteItems).toEqual(["Walk the parcel", "Send docs"]);
  });

  it("complete: an unknown handoff is 404 by class", async () => {
    h.handoff.completeHandoff.mockRejectedValueOnce(new ChecklistTargetNotFoundError("Handoff"));
    const res = await request(app).post("/api/deals/handoffs/h1/complete").send({});
    expect(res.status).toBe(404);
  });

  it("complete: a database fault is 500 without its text (was a 400 carrying it)", async () => {
    h.handoff.completeHandoff.mockRejectedValueOnce(dbFault());
    const res = await request(app).post("/api/deals/handoffs/h1/complete").send({});
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("complete: a plain Error carrying the refusal's wording is a 500, not a 400", async () => {
    h.handoff.completeHandoff.mockRejectedValueOnce(new Error("Cannot complete handoff — 1 required checklist item(s) incomplete: x"));
    const res = await request(app).post("/api/deals/handoffs/h1/complete").send({});
    expect(res.status).toBe(500);
  });
});

describe("D-7a, on the real implementations", () => {
  it("the deal checklist toggle refuses an unknown item before writing", async () => {
    const { dueDiligenceRepo } = await import("../../server/storage/dueDiligenceRepo");
    const updateDealChecklist = vi.fn(async () => ({ id: 1 }));
    const self = {
      getDealChecklist: async () => ({ id: 1, items: [{ id: "a", title: "A" }] }),
      updateDealChecklist,
    };
    await expect(
      dueDiligenceRepo.updateDealChecklistItem.call(self as never, 42, 4, "zzz", { checked: true }),
    ).rejects.toMatchObject({ name: "ChecklistTargetNotFoundError", entity: "Checklist item" });
    expect(updateDealChecklist).not.toHaveBeenCalled();

    await dueDiligenceRepo.updateDealChecklistItem.call(self as never, 42, 4, "a", { checked: true });
    expect(updateDealChecklist).toHaveBeenCalledTimes(1);
  });

  it("the deal checklist toggle names a missing checklist by class", async () => {
    const { dueDiligenceRepo } = await import("../../server/storage/dueDiligenceRepo");
    const self = { getDealChecklist: async () => undefined, updateDealChecklist: vi.fn() };
    await expect(
      dueDiligenceRepo.updateDealChecklistItem.call(self as never, 42, 4, "a", { checked: true }),
    ).rejects.toBeInstanceOf(ChecklistTargetNotFoundError);
  });

  it("the handoff toggle refuses an unknown item before writing", async () => {
    const real = await vi.importActual<typeof import("../../server/services/dealHandoffService")>(
      "../../server/services/dealHandoffService",
    );
    h.dbRows = [
      {
        credentials: {
          handoffs: [
            {
              id: "h1",
              status: "pending",
              checklist: [{ id: "i1", label: "Walk the parcel", required: true, completed: false }],
            },
          ],
        },
      },
    ];
    h.dbWrites = 0;
    await expect(real.updateHandoffChecklist(42, "h1", "nope", true)).rejects.toMatchObject({
      name: "ChecklistTargetNotFoundError",
      entity: "Checklist item",
    });
    expect(h.dbWrites).toBe(0);

    await expect(real.updateHandoffChecklist(42, "missing", "i1", true)).rejects.toMatchObject({ entity: "Handoff" });

    const done = await real.updateHandoffChecklist(42, "h1", "i1", true);
    expect(done.checklist[0].completed).toBe(true);
    expect(h.dbWrites).toBeGreaterThan(0);
  });

  it("the handoff completion raises the typed refusal for open required items", async () => {
    const real = await vi.importActual<typeof import("../../server/services/dealHandoffService")>(
      "../../server/services/dealHandoffService",
    );
    h.dbRows = [
      {
        credentials: {
          handoffs: [
            { id: "h1", status: "in_progress", checklist: [{ id: "i1", label: "Walk the parcel", required: true, completed: false }] },
          ],
        },
      },
    ];
    await expect(real.completeHandoff(42, "h1")).rejects.toBeInstanceOf(HandoffIncompleteError);
  });
});

describe("vacuity", () => {
  it("the sentinel would be caught by the leak pattern", () => {
    expect(SENTINEL).toMatch(LEAK);
  });
});
