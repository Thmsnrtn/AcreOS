/**
 * A closed purchase whose price or closing date is corrected moves the
 * property's purchase price and date with it, as long as the property still
 * holds what this deal wrote. A figure a person typed there stays.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("purchaseFollowsItsDeal");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/dealLifecycleEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/dealLifecycleEvents")>()),
  recordDealTransitionEvidence: vi.fn(),
}));
vi.mock("../../server/websocket", () => ({ wsServer: { broadcastToOrg: vi.fn() } }));

const tag = `pfd${Math.random().toString(36).slice(2, 10)}`;
const DAY = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

describe.runIf(realDbAvailable)("a closed purchase and its property (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let s: typeof import("@shared/schema");
  let db: typeof import("../../server/db")["db"];
  let storage: typeof import("../../server/storage")["storage"];
  let orgId = 0;

  async function purchase(property: Record<string, unknown> = {}) {
    const [p] = await db.insert(s.properties).values({
      organizationId: orgId, apn: `${tag}-${Math.random()}`, county: "Llano", state: "TX", sizeAcres: "10", status: "under_contract", ...property,
    } as never).returning();
    const [d] = await db.insert(s.deals).values({
      organizationId: orgId, propertyId: p.id, type: "acquisition", status: "in_escrow", acceptedAmount: "50000", closingDate: DAY("2026-11-03"),
    } as never).returning();
    return { dealId: d.id, propertyId: p.id };
  }
  const change = (id: number, updates: Record<string, unknown>) => storage.updateDeal(id, updates as never, undefined, orgId);
  const held = async (id: number) => {
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, id));
    return [Number(p.purchasePrice), p.purchaseDate?.toISOString().slice(0, 10) ?? null];
  };
  const typed = (id: number, values: Record<string, unknown>) => db.update(s.properties).set(values).where(eq(s.properties.id, id));

  beforeAll(async () => {
    s = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    orgId = (await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning())[0].id;
  });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 1000));
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, [orgId]).catch(() => undefined);
  });

  it("follows a corrected price and date, each time", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    expect(await held(propertyId)).toEqual([50000, "2026-11-03"]);
    await change(dealId, { acceptedAmount: "45000" });
    expect(await held(propertyId)).toEqual([45000, "2026-11-03"]);
    await change(dealId, { acceptedAmount: "45500", closingDate: DAY("2026-11-10") });
    expect(await held(propertyId)).toEqual([45500, "2026-11-10"]);
  });

  it("follows after a bulk close", async () => {
    const { dealId, propertyId } = await purchase();
    await storage.bulkUpdateDeals(orgId, [dealId], { status: "closed" });
    expect(await held(propertyId)).toEqual([50000, "2026-11-03"]);
    await change(dealId, { acceptedAmount: "45000" });
    expect(await held(propertyId)).toEqual([45000, "2026-11-03"]);
  });

  it("leaves a figure somebody typed, and still moves the other one", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    await typed(propertyId, { purchasePrice: "51250" });
    await change(dealId, { acceptedAmount: "45000", closingDate: DAY("2026-11-10") });
    expect(await held(propertyId)).toEqual([51250, "2026-11-10"]);
  });

  it("leaves a figure that was there before the close, even one that agrees with the deal", async () => {
    const { dealId, propertyId } = await purchase({ purchasePrice: "50000", purchaseDate: DAY("2026-11-03") });
    await change(dealId, { status: "closed" });
    await change(dealId, { acceptedAmount: "45000", closingDate: DAY("2026-11-10") });
    expect(await held(propertyId)).toEqual([50000, "2026-11-03"]);
  });

  it("a cleared price, a $0 price and a date still ahead change nothing", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    await change(dealId, { acceptedAmount: null, closingDate: null });
    await change(dealId, { acceptedAmount: "0", closingDate: new Date(Date.now() + 30 * 86_400_000) });
    expect(await held(propertyId)).toEqual([50000, "2026-11-03"]);
  });

  it("a date after the property was sold is not a purchase date", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    await typed(propertyId, { status: "sold", soldDate: DAY("2026-11-20"), soldPrice: "70000" });
    await change(dealId, { acceptedAmount: "45000", closingDate: DAY("2026-11-25") });
    expect(await held(propertyId)).toEqual([45000, "2026-11-03"]);
  });

  it("a contract assigned to a buyer moves nothing", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    await db.insert(s.contractAssignments).values({ organizationId: orgId, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status: "signed" } as never);
    await change(dealId, { acceptedAmount: "45000" });
    expect(await held(propertyId)).toEqual([50000, "2026-11-03"]);
  });

  it("taking the close back still clears a corrected price", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    await change(dealId, { acceptedAmount: "45000" });
    const { changeSinceClose } = await import("../../server/storage/parcelAtClose");
    expect(await changeSinceClose(orgId, propertyId, dealId)).toMatchObject({ before: { purchasePrice: null }, after: { purchasePrice: "45000" } });
  });

  it("two corrections at once end at the price the deal ends with", async () => {
    const { dealId, propertyId } = await purchase();
    await change(dealId, { status: "closed" });
    const { promise: started, resolve: holding } = Promise.withResolvers<number>();
    const { promise: finish, resolve: letGo } = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      const { rows } = (await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as { rows: { pid: number }[] };
      await tx.select({ id: s.properties.id }).from(s.properties).where(eq(s.properties.id, propertyId)).for("update");
      holding(rows[0].pid);
      await finish;
    });
    const pid = await started;
    const first = change(dealId, { acceptedAmount: "45000" });
    let waited = false;
    for (let i = 0; i < 200 && !waited; i++) {
      const { rows } = (await db.execute(sql`select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`)) as unknown as { rows: unknown[] };
      waited = rows.length > 0;
      if (!waited) await new Promise((r) => setTimeout(r, 25));
    }
    // The later correction lands on the deal while the first still waits for the property.
    await db.update(s.deals).set({ acceptedAmount: "42000" }).where(eq(s.deals.id, dealId));
    letGo();
    await holder;
    await first;
    expect(waited).toBe(true);
    expect((await held(propertyId))[0]).toBe(42000);
  });
});
