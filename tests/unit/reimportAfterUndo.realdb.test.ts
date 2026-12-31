/**
 * After "Undo this import" (or deleting the leads), importing the corrected
 * file brings the rows in (2026-12-21).
 *
 * Undo deletes the leads softly, and every importer's "do we already have this
 * parcel?" read counted deleted leads, so the corrected file came back "already
 * in AcreOS" with nothing in the list. The reads must still SEE deleted leads:
 * a person who opted out and was deleted must not come back contactable
 * (leadReadersSkipSoftDeleted.test.ts). What changed is which deleted lead
 * blocks: only one that opted out (existingLeadBlocksImport).
 *
 * `IMPORTERS` is the population. Each is run for real against a real database,
 * and the last block derives, from the server's source, every place that reads
 * the suppression hook or builds a parcel index, so a fifth importer that is
 * not listed here fails.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import ts from "typescript";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { REPO_ROOT, listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

useRealDb("reimportAfterUndo.realdb.test.ts");
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const tag = `ri${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ownerId = `${tag}-owner`;

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (
      req: { header(n: string): string | undefined; user?: unknown },
      _res: unknown,
      next: () => void,
    ) => {
      const id = req.header("x-test-user") as string;
      req.user = { id, email: `${id}@reimport.test` };
      next();
    },
  };
});
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

let app: import("express").Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let storage: typeof import("../../server/storage").storage;
let orgId = 0;

/** Imports ONE parcel and answers how many leads it says it created. */
type Importer = { file: string; what: string; importParcel: (apn: string) => Promise<number> };
const post = (url: string) => request(app).post(url).set("x-test-user", ownerId);

const IMPORTERS: Importer[] = [
  {
    file: "server/services/importExport.ts",
    what: "importLeads (Settings, Data import, the background job)",
    importParcel: async (apn) => {
      const { importLeads } = await import("../../server/services/importExport");
      return (await importLeads([{ "First Name": "Ada", "Last Name": tag, APN: apn, County: "Travis", State: "TX" }], orgId)).successCount;
    },
  },
  {
    file: "server/routes-leads.ts",
    what: "POST /api/leads/csv-import (Smart CSV)",
    importParcel: async (apn) => {
      const res = await post("/api/leads/csv-import").send({ rows: [{ firstName: "Ada", lastName: tag, apn, county: "Travis", state: "TX" }] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.imported;
    },
  },
  {
    file: "server/routes-leads.ts",
    what: "POST /api/leads/import/tax-delinquent",
    importParcel: async (apn) => {
      const res = await post("/api/leads/import/tax-delinquent")
        .send({ mappedData: [{ parcel_id: apn, owner_name: `Ada ${tag}`, county: "Travis", state: "TX" }], columnMapping: {} });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.successCount;
    },
  },
  {
    file: "server/services/taxDelinquentPipeline.ts",
    what: "processTaxDelinquentImport (county tax list)",
    importParcel: async (apn) => {
      const { processTaxDelinquentImport } = await import("../../server/services/taxDelinquentPipeline");
      const out = await processTaxDelinquentImport(orgId, 1, `Parcel ID,Owner Name,State,County\n${apn},ADA ${tag},TX,Travis\n`);
      expect(out.errorDetails).toEqual([]);
      return out.imported;
    },
  },
];

describe.runIf(realDbAvailable)("importing again after the leads were deleted", () => {
  const live = async () =>
    db.select().from(s.leads).where(orm.and(orm.eq(s.leads.organizationId, orgId), orm.isNull(s.leads.deletedAt)));
  const deleteAll = async () => {
    const ids = (await live()).map((l) => l.id);
    expect(await storage.bulkDeleteLeads(orgId, ids, ownerId)).toBe(ids.length);
  };
  const clear = () => db.delete(s.leads).where(orm.eq(s.leads.organizationId, orgId));

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ storage } = await import("../../server/storage"));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    const [org] = await db.insert(s.organizations)
      .values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId, subscriptionTier: "scale" } as never).returning();
    orgId = org.id;
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      for (const t of [s.leadImportBatches, s.activityLog, s.auditLog, s.leads, s.teamMembers]) {
        await db.delete(t).where(orm.eq(t.organizationId, orgId)).catch(() => undefined);
      }
      await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  for (const importer of IMPORTERS) {
    describe(importer.what, () => {
      it("brings a deleted lead's parcel back in, and still skips one that is there", async () => {
        await clear();
        expect(await importer.importParcel("114-20-007")).toBe(1);
        expect(await importer.importParcel("114-20-007"), "a live lead is a duplicate").toBe(0);
        await deleteAll();
        expect(await importer.importParcel("114-20-007"), "a deleted lead is not").toBe(1);
        expect(await live()).toHaveLength(1);
      });

      for (const [how, flags] of [
        ["is do-not-contact", { doNotContact: true }],
        ["opted out", { doNotContact: false, optOutDate: new Date("2026-11-01T00:00:00Z") }],
      ] as const) {
        it(`does not bring back someone deleted who ${how}`, async () => {
          await clear();
          expect(await importer.importParcel("114-20-008")).toBe(1);
          await db.update(s.leads).set(flags).where(orm.eq(s.leads.organizationId, orgId));
          await deleteAll();
          expect(await importer.importParcel("114-20-008")).toBe(0);
          expect(await live()).toHaveLength(0);
        });
      }
    });
  }

  it("the customer's own path: Smart CSV, Undo this import, then the corrected file", async () => {
    await clear();
    const { createImportBatch, undoImportBatch } = await import("../../server/services/leads/importBatches");
    const batch = await createImportBatch(orgId, ownerId, { sourceFormat: "mapped", fileName: "county.csv", rowCount: 2 });
    const rows = (city: string) => ["1-1", "1-2"].map((apn) => ({ lastName: tag, apn, county: "Travis", state: "TX", city }));
    const first = await post("/api/leads/csv-import").send({ rows: rows("Wrong column"), importBatchId: batch.id });
    expect(first.body).toMatchObject({ imported: 2 });
    expect(await undoImportBatch(orgId, batch.id, ownerId)).toMatchObject({ ok: true, removed: 2 });
    const second = await post("/api/leads/csv-import").send({ rows: rows("Austin") });
    expect(second.body).toMatchObject({ imported: 2, skippedExisting: 0 });
    expect((await live()).map((l) => l.city)).toEqual(["Austin", "Austin"]);
  });

  describe("a list of people with no parcel numbers (matched on name, phone or email)", () => {
    const importContact = async (over: Record<string, string> = {}) => {
      const { importLeads } = await import("../../server/services/importExport");
      return (await importLeads([{ "First Name": "Cal", "Last Name": tag, ...over }], orgId)).successCount;
    };

    it("comes back after being deleted; a live match and an opted-out one still block", async () => {
      await clear();
      expect(await importContact()).toBe(1);
      expect(await importContact()).toBe(0);
      await deleteAll();
      expect(await importContact()).toBe(1);
      await db.update(s.leads).set({ doNotContact: true }).where(orm.eq(s.leads.organizationId, orgId));
      await deleteAll();
      expect(await importContact()).toBe(0);
    });

    it("an opted-out match is found behind any number of deleted ones", async () => {
      await clear();
      const row = { organizationId: orgId, firstName: "Cal", lastName: tag, deletedAt: new Date("2026-12-01T00:00:00Z") };
      await db.insert(s.leads).values(Array.from({ length: 30 }, () => row) as never);
      await db.insert(s.leads).values({ ...row, doNotContact: true } as never);
      expect(await importContact()).toBe(0);
    });
  });
});

describe("every importer asks the one rule", () => {
  // An importer reads the suppression hook, or builds an index of the parcels
  // the organization has. (parcelDedupe.ts and the hook define those two.)
  const MARKS = new Set(["loadOutreachSuppression", "createParcelDedupeIndex"]);
  const DEFINITIONS = new Set(["server/services/leads/parcelDedupe.ts", "server/services/leads/importSuppressionHook.ts"]);
  // 2026-12-31: the property import keys parcels with the same index. A property
  // has nobody to have opted out, so the lead rule has no say there. Each name
  // holds only while the function reads no lead at all (asserted below).
  const PROPERTY_FUNCTIONS = ["server/services/importExport.ts:importProperties", "server/services/importExport.ts:parcelsOnFile"];

  const propertyFunctionsMet: string[] = [];

  /** Per file: how many functions both read the mark, and of those how many ask existingLeadBlocksImport. */
  function importersIn(file: string): Array<{ asksTheRule: boolean }> {
    const sf = parseSource(file, fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));
    const found = new Map<ts.Node, { asksTheRule: boolean }>();
    const owner = (n: ts.Node): ts.Node => {
      // The importer is the outermost function that is not the route registrar.
      let best: ts.Node = sf;
      for (let p: ts.Node | undefined = n; p; p = p.parent) {
        if ((ts.isFunctionLike(p) && !(ts.isFunctionDeclaration(p) && /^register/.test(p.name?.text ?? "")))) best = p;
      }
      return best;
    };
    const visit = (n: ts.Node, on: (id: ts.Identifier) => void): void => {
      if (ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n)) on(n);
      ts.forEachChild(n, (c) => visit(c, on));
    };
    visit(sf, (id) => {
      if (MARKS.has(id.text) && ts.isCallExpression(id.parent) && id.parent.expression === id) found.set(owner(id), { asksTheRule: false });
    });
    visit(sf, (id) => {
      const unit = id.text === "existingLeadBlocksImport" ? found.get(owner(id)) : undefined;
      if (unit) unit.asksTheRule = true;
    });
    for (const unit of [...found.keys()]) {
      const name = ts.isFunctionDeclaration(unit) ? `${file}:${unit.name?.text}` : "";
      if (!PROPERTY_FUNCTIONS.includes(name)) continue;
      let readsLeads = false;
      visit(unit, (id) => { if (id.text === "leads") readsLeads = true; });
      if (readsLeads) continue;
      propertyFunctionsMet.push(name);
      found.delete(unit);
    }
    return [...found.values()];
  }

  it("the list above is every importer in the server, and each asks existingLeadBlocksImport", () => {
    const sources = listServerSources().map(rel).filter((f) => !DEFINITIONS.has(f));
    expect(sources.length).toBeGreaterThan(500); // the walk still reaches the tree
    const byFile = Object.fromEntries(
      sources.map((f) => [f, importersIn(f)] as const).filter(([, units]) => units.length > 0).map(([f, units]) => [f, units]),
    );
    const listed: Record<string, number> = {};
    for (const i of IMPORTERS) listed[i.file] = (listed[i.file] ?? 0) + 1;
    expect(Object.fromEntries(Object.entries(byFile).map(([f, u]) => [f, u.length]))).toEqual(listed);
    expect(Object.entries(byFile).filter(([, u]) => u.some((x) => !x.asksTheRule)).map(([f]) => f)).toEqual([]);
    expect(propertyFunctionsMet.sort()).toEqual(PROPERTY_FUNCTIONS);
  });
});
