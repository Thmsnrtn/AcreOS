/**
 * Audits of e3debe0 and 224a5c0 — a deal status transition's evidence
 * (entering offer_sent = an offer made; leaving closed = the recorded sale
 * retracted) was recorded by one route, then by seven route-level emitters,
 * while the undo, the bulk endpoint, workflows, the agent, voice-call CRM
 * updates, title closing and soft deletes wrote `deals.status` without it.
 *
 * The evidence now lives where the status is written: the deal repository.
 * The population is every write to the deals table in server/ — Drizzle
 * `.update(…)`/`.delete(…)` by any alias or namespace import, and raw
 * `UPDATE deals` / `DELETE FROM deals` SQL — enumerated from the source:
 * outside server/storage/ there must be none, and every repository method
 * that writes the table must record the evidence. A new raw writer is the
 * thing that fails.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const H = vi.hoisted(() => ({
  activation: [] as Array<Record<string, unknown>>,
  retracted: [] as Array<[number, number]>,
  before: null as null | { status: string; propertyId: number | null },
  after: null as null | Record<string, unknown>,
  /** The deal hangs off a SAMPLE- parcel (isSampleLineageDeal's read). */
  sample: false,
  sampleReads: 0,
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/eventMeshPublisher", () => ({
  eventMeshPublisher: {
    dealDiscovered: async () => undefined,
    dealClosed: async () => undefined,
    dealUpdated: async () => undefined,
  },
}));
vi.mock("../../server/services/activation", () => ({
  recordActivationEventAsync: (a: Record<string, unknown>) => void H.activation.push(a),
}));
// A reopen retracts the sale through THE joint retraction (training label AND
// market-network contribution, DEFECT-0235); retractClosedSale is pinned
// against a real database in networkContributionRetractedOnReopen.realdb.test.ts.
vi.mock("../../server/services/marketNetworkContributor", () => ({
  closedSaleDealKey: (o: number, d: number) => `key-${o}-${d}`,
  retractClosedSale: async (o: number, d: number) => void H.retracted.push([o, d]),
}));
vi.mock("../../server/db", () => {
  const chain = (rows: () => unknown[]) => {
    const c: Record<string, unknown> = {};
    for (const m of ["from", "where", "limit", "set", "returning"]) c[m] = () => c;
    c.then = (f: (v: unknown) => unknown, r?: (e: unknown) => unknown) => Promise.resolve(rows()).then(f, r);
    return c;
  };
  const db: Record<string, unknown> = {
      // isSampleLineageDeal selects `{ id }` alone; every other read is the pre-image.
      select: (fields?: Record<string, unknown>) =>
        chain(() =>
          fields && Object.keys(fields).length === 1 && "id" in fields
            ? (H.sampleReads++, H.sample)
              ? [{ id: 9 }]
              : []
            : H.before
              ? [H.before]
              : [],
        ),
      update: () => chain(() => (H.after ? [H.after] : [])),
  };
  // A bulk stage move runs in a transaction (DEFECT-0276 (2)).
  db.transaction = (fn: (tx: unknown) => unknown) => fn(db);
  return { db };
});

const ROOT = path.resolve(__dirname, "../..");
function serverFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts") && !/\.test\.|\.spec\./.test(e.name)) out.push(p);
    }
  };
  walk(path.join(ROOT, "server"));
  return out;
}

/**
 * Names the `deals` table is bound to in a file: a named import from the
 * shared schema (`deals`, `deals as dealsTable`), by any specifier that
 * reaches it (`@shared/schema`, a relative `shared/schema` path), or a
 * namespace import (`import * as schema` → `schema.deals`).
 */
function dealsAliases(src: string): string[] {
  const names = new Set<string>();
  const fromSchema = String.raw`from\s*["'](?:@shared\/schema|[./]*shared\/schema)[^"']*["']`;
  for (const m of src.matchAll(new RegExp(String.raw`import\s*\{([^}]*)\}\s*` + fromSchema, "g"))) {
    for (const part of m[1].split(",")) {
      const t = part.trim().replace(/^type\s+/, "");
      const a = t.match(/^deals(?:\s+as\s+(\w+))?$/);
      if (a) names.add(a[1] ?? "deals");
    }
  }
  for (const m of src.matchAll(new RegExp(String.raw`import\s*\*\s*as\s+(\w+)\s*` + fromSchema, "g"))) {
    names.add(`${m[1]}\\.deals`);
  }
  return [...names];
}
/** Every write to the deals table: Drizzle update/delete by any alias, and raw SQL. */
function dealsUpdates(src: string): number[] {
  const at: number[] = [];
  for (const name of dealsAliases(src)) {
    for (const m of src.matchAll(new RegExp(String.raw`\.(?:update|delete)\(\s*${name}\s*\)`, "g"))) at.push(m.index ?? 0);
  }
  // Raw SQL in a `sql` tagged template: DELETE FROM deals, or an UPDATE deals
  // whose SET names status (paxLearning's `UPDATE deals SET property_id` is
  // not a status write). Anchored on the tag, so text between two unrelated
  // templates is never read as one statement.
  for (const m of src.matchAll(/\bsql`([^`]*)`/g)) {
    const body = m[1];
    if (/\bdelete\s+from\s+"?deals"?\b/i.test(body) || (/\bupdate\s+"?deals"?\s/i.test(body) && /\bstatus\b/i.test(body))) {
      at.push(m.index ?? 0);
    }
  }
  return at;
}

beforeEach(() => {
  H.activation = [];
  H.retracted = [];
  H.before = null;
  H.after = null;
});

describe("every deal status write passes the repository, which records the evidence", () => {
  it("no file outside server/storage/ writes the deals table directly", () => {
    const offenders: string[] = [];
    for (const abs of serverFiles()) {
      if (abs.includes(`${path.sep}server${path.sep}storage${path.sep}`)) continue;
      const src = stripComments(fs.readFileSync(abs, "utf8"));
      if (dealsUpdates(src).length > 0) offenders.push(path.relative(ROOT, abs));
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("every repository method that writes the deals table records the transition's evidence", () => {
    const writers = new Set<string>();
    const missing: string[] = [];
    for (const abs of serverFiles()) {
      if (!abs.includes(`${path.sep}server${path.sep}storage${path.sep}`)) continue;
      const src = stripComments(fs.readFileSync(abs, "utf8"));
      const methodStarts = [...src.matchAll(/async\s+(\w+)\s*\(\s*this:\s*DatabaseStorage|export\s+async\s+function\s+(\w+)\s*\(/g)].map((m) => ({ at: m.index ?? 0, name: m[1] ?? m[2] }));
      for (const at of dealsUpdates(src)) {
        const method = methodStarts.filter((m) => m.at < at).at(-1);
        if (!method) {
          missing.push(`${path.relative(ROOT, abs)}: a deals write outside any repository method`);
          continue;
        }
        writers.add(method.name);
        const next = methodStarts.find((m) => m.at > method.at)?.at ?? src.length;
        const body = src.slice(method.at, next);
        if (!/recordDealTransitionEvidence\(/.test(body)) missing.push(`${path.relative(ROOT, abs)}: ${method.name}`);
      }
    }
    // Vacuity, by name. 2027-01-01: bulkDeleteDeals, deleteProperty and
    // bulkDeleteProperties delete through deleteDealsWhere. purgeOldDeals is a
    // hard delete (audit of 7cc7345).
    expect([...writers].sort()).toEqual(["bulkUpdateDeals", "deleteDealsWhere", "purgeOldDeals", "updateDeal"]);
    expect(missing, missing.join("\n")).toEqual([]);
  });
});

describe("the repository records the evidence on a real transition", () => {
  it("updateDeal from closed retracts the recorded sale; into offer_sent records the offer", async () => {
    const { dealRepo } = await import("../../server/storage/dealRepo");
    H.before = { status: "closed", propertyId: 3 };
    H.after = { id: 9, organizationId: 5, status: "negotiating", propertyId: 3 };
    // `closed` is terminal; the one path that reopens a deal is the bulk
    // undo's backward move (audit of 9ed61f4).
    await dealRepo.updateDeal.call({} as never, 9, { status: "negotiating" }, undefined, 5, { backwardUndo: true });
    await vi.waitFor(() => expect(H.retracted).toHaveLength(1));
    expect(H.retracted).toEqual([[5, 9]]);

    H.before = { status: "negotiating", propertyId: 3 };
    H.after = { id: 9, organizationId: 5, status: "offer_sent", offerAmount: "12000", propertyId: 3 };
    await dealRepo.updateDeal.call({} as never, 9, { status: "offer_sent" }, undefined, 5);
    // The sample-lineage read is a lazy import before the record (DEFECT-0265 (2)).
    await vi.waitFor(() => expect(H.activation).toHaveLength(1), { timeout: 10_000 });
    expect(H.activation).toEqual([expect.objectContaining({ orgId: 5, eventName: "first_offer_made", eventValue: { dealId: 9, offerAmount: "12000" } })]);
  });

  describe("first_offer_made names who made it, and is never a demo deal (DEFECT-0265 (2))", () => {
    beforeEach(() => {
      H.activation = [];
      H.retracted = [];
      H.sample = false;
      H.sampleReads = 0;
      H.before = { status: "negotiating", propertyId: 3 };
      H.after = { id: 9, organizationId: 5, status: "offer_sent", offerAmount: "12000", propertyId: 3 };
    });

    it("a person's move records that person", async () => {
      const { dealRepo } = await import("../../server/storage/dealRepo");
      await dealRepo.updateDeal.call({} as never, 9, { status: "offer_sent" }, undefined, 5, { actorUserId: "user-7" });
      await vi.waitFor(() => expect(H.activation).toHaveLength(1), { timeout: 10_000 });
      expect(H.activation).toEqual([expect.objectContaining({ eventName: "first_offer_made", userId: "user-7" })]);
    });

    it("a move with no person behind it (workflow, import) records no one — never a guess", async () => {
      const { dealRepo } = await import("../../server/storage/dealRepo");
      await dealRepo.updateDeal.call({} as never, 9, { status: "offer_sent" }, undefined, 5);
      await vi.waitFor(() => expect(H.activation).toHaveLength(1), { timeout: 10_000 });
      expect(H.activation).toEqual([expect.objectContaining({ eventName: "first_offer_made", userId: null })]);
    });

    it("a bulk move carries the person too", async () => {
      const { dealRepo } = await import("../../server/storage/dealRepo");
      H.before = { id: 9, status: "negotiating", propertyId: 3 } as never;
      H.after = { id: 9 }; // the compare-and-set matched the row it read
      await dealRepo.bulkUpdateDeals.call({} as never, 5, [9], { status: "offer_sent" }, { actorUserId: "user-8" });
      await vi.waitFor(() => expect(H.activation).toHaveLength(1), { timeout: 10_000 });
      expect(H.activation).toEqual([expect.objectContaining({ eventName: "first_offer_made", userId: "user-8" })]);
    });

    it("a SAMPLE deal dragged to offer_sent is not the customer's first offer", async () => {
      H.sample = true;
      const { dealRepo } = await import("../../server/storage/dealRepo");
      await dealRepo.updateDeal.call({} as never, 9, { status: "offer_sent" }, undefined, 5, { actorUserId: "user-7" });
      await vi.waitFor(() => expect(H.sampleReads).toBeGreaterThan(0), { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 50));
      expect(H.activation).toEqual([]);
      // Only the activation is skipped — the transition itself was written.
    });
  });

  it("every human status-move route passes who moved the deal", async () => {
    // Population: the route registrations that write deals.status for a
    // signed-in person, plus the two Pax tools that move a deal for one.
    const SITES: Array<[string, RegExp]> = [
      ["server/routes-deals.ts", /storage\.updateDeal\(dealId, validated,[^\n]*\)/],
      // 2026-12-22: the stage route saves the closing price and date in the same write.
      ["server/routes-deals.ts", /storage\.updateDeal\(dealId, \{ \.\.\.details\.data, status: stage \}[^\n]*\)/],
      ["server/routes-deals.ts", /storage\.updateDeal\(dealId, \{ status: nextStatus \}[^\n]*\)/],
      ["server/routes-deals.ts", /storage\.bulkUpdateDeals\(org\.id, ids, updates[^\n]*\)/],
      ["server/routes.ts", /storage\.bulkUpdateDeals\(org\.id, idsToUpdate[^\n]*\)/],
      ["server/routes.ts", /storage\.updateDeal\(state\.id, \{ status: state\.previousStage \}[^\n]*\)/],
      ["server/routes-bulk.ts", /storage\.bulkUpdateDeals\(orgId, parsedIds[^\n]*\)/],
      ["server/ai/tools.ts", /storage\.updateDeal\(args\.deal_id, dealUpdates[^\n]*\)/],
      ["server/ai/tools.ts", /storage\.updateDeal\(deal\.id, \{ status: "offer_sent"[^\n]*\)/],
    ];
    for (const [file, re] of SITES) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
      const m = src.match(re);
      expect(m, `${file}: ${re} no longer matches — update the population`).not.toBeNull();
      expect(m![0], `${file}: this status write does not say who made it`).toMatch(/actorUserId:/);
    }
  });

  it("the repository refuses a move the state machine forbids — every writer passes here (audit of 9ed61f4)", async () => {
    const { dealRepo, DealTransitionRefusedError } = await import("../../server/storage/dealRepo");
    H.before = { status: "closed", propertyId: 3 };
    H.after = { id: 9, organizationId: 5, status: "negotiating", propertyId: 3 };
    await expect(dealRepo.updateDeal.call({} as never, 9, { status: "negotiating" }, undefined, 5)).rejects.toBeInstanceOf(
      DealTransitionRefusedError,
    );
    H.before = { status: "deleted", propertyId: 3 };
    await expect(dealRepo.updateDeal.call({} as never, 9, { status: "closed" }, undefined, 5)).rejects.toThrow(/deleted deal/);
    // Not even the undo moves a deleted deal, or to a word that is not a stage.
    await expect(dealRepo.updateDeal.call({} as never, 9, { status: "negotiating" }, undefined, 5, { backwardUndo: true })).rejects.toThrow(/deleted deal/);
    H.before = { status: "offer_sent", propertyId: 3 };
    await expect(dealRepo.updateDeal.call({} as never, 9, { status: "closing" }, undefined, 5, { backwardUndo: true })).rejects.toThrow(/not a valid deal status/);
    expect(H.retracted).toEqual([]);
  });

  it("bulkUpdateDeals refuses the whole batch when one move is illegal", async () => {
    const { dealRepo, DealTransitionRefusedError } = await import("../../server/storage/dealRepo");
    H.before = { id: 9, status: "closed" } as never;
    await expect(dealRepo.bulkUpdateDeals.call({} as never, 5, [9], { status: "offer_sent" })).rejects.toBeInstanceOf(
      DealTransitionRefusedError,
    );
  });

  it("a write that does not move the status records nothing", async () => {
    const { dealRepo } = await import("../../server/storage/dealRepo");
    H.before = { status: "closed", propertyId: 3 };
    H.after = { id: 9, organizationId: 5, status: "closed", propertyId: 3 };
    await dealRepo.updateDeal.call({} as never, 9, { notes: "x" }, undefined, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(H.retracted).toEqual([]);
    expect(H.activation).toEqual([]);
  });
});
