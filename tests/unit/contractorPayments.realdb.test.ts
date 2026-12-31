/**
 * Paying a contractor is recorded, counted in the year it was paid, and can be
 * taken back (2026-12-30).
 *
 * The Contractors page promised a year-to-date total and no screen could record
 * a payment, so it always read $0. The total was also stored when a payment was
 * recorded, so last year's figure would have stayed up after January 1. These
 * drive the real routes against a real database built from this repository.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("contractorPayments.realdb.test.ts");

const h = vi.hoisted(() => {
  process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);
  return { role: "owner", logged: [] as unknown[] };
});
vi.mock("../../server/utils/logger", () => {
  const log = (...a: unknown[]) => { h.logged.push(a); };
  return { logger: { info: log, warn: log, error: log, debug: log } };
});
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
// The organization is attached here; the read-only gate behind it is the real one.
vi.mock("../../server/middleware/getOrCreateOrg", async () => {
  const { viewerReadOnlyGate } = await import("../../server/middleware/viewerReadOnlyGate");
  return { getOrCreateOrg: viewerReadOnlyGate };
});
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<typeof import("../../server/utils/permissions")>()),
  getUserPermissionContext: async () => ({ role: h.role }),
}));

const tag = `cpay-${Math.random().toString(36).slice(2, 10)}`;
let orgA = 0;
let orgB = 0;
let propA = 0;

async function q(text: string, ...vals: unknown[]): Promise<Array<Record<string, any>>> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows;
}

async function appFor(organizationId: number, timezone = "America/New_York") {
  const { registerContractorRoutes } = await import("../../server/routes-contractors");
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId, timezone };
    req.organizationId = organizationId;
    req.user = { id: `${tag}-user`, email: "owner@flipper.test" };
    next();
  });
  registerContractorRoutes(a);
  return a;
}

async function contractor(org = orgA, name = "Roofer"): Promise<string> {
  return (await q("INSERT INTO contractors (organization_id, name) VALUES ($1, $2) RETURNING id", org, name))[0].id;
}
const paymentsOf = (id: string) => q("SELECT * FROM contractor_payments WHERE contractor_id = $1", id);
const good = (over: Record<string, unknown> = {}) => ({ amountCents: 800_000, paidAt: "2026-06-10", method: "check", ...over });

async function pay(id: string, over: Record<string, unknown> = {}, org = orgA, zone?: string) {
  return request(await appFor(org, zone)).post(`/api/contractors/${id}/payments`).send(good(over));
}
async function listed(id: string, zone?: string) {
  const res = await request(await appFor(orgA, zone)).get("/api/contractors");
  expect(res.status).toBe(200);
  return { ...res.body, row: res.body.contractors.find((c: { id: string }) => c.id === id) };
}

describe.runIf(realDbAvailable)("contractor payments — real database", () => {
  beforeAll(async () => {
    const org = async (n: string) =>
      (await q("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $1) RETURNING id", `${tag}-${n}`))[0].id as number;
    orgA = await org("a");
    orgB = await org("b");
    propA = (await q("INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Middlesex', 'MA', '0.2', 'owned') RETURNING id", orgA, tag))[0].id;
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    // audit_log is hash-chained and cannot be deleted, so an org that wrote one stays as an empty shell.
    await deleteOrgRows(db, [orgA, orgB]).catch(() => undefined);
    expect(await q("SELECT id FROM contractors WHERE organization_id IN ($1, $2)", orgA, orgB)).toEqual([]);
  });
  beforeEach(() => {
    h.role = "owner";
    h.logged.length = 0;
    vi.useFakeTimers({ now: new Date("2026-12-30T17:00:00Z"), toFake: ["Date"] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("a recorded payment is in the total the page reads, with the server's own threshold", async () => {
    const id = await contractor();
    expect((await listed(id)).row).toMatchObject({ ytdPaidCents: 0, ytdCountedCents: 0, lifetimePaidCents: 0 });
    expect((await pay(id)).status).toBe(201);
    const after = await listed(id);
    expect(after.row).toMatchObject({ ytdPaidCents: 800_000, ytdCountedCents: 800_000, lifetimePaidCents: 800_000 });
    const { NEC_THRESHOLD_CENTS } = await import("../../server/services/form1099NecPayer");
    expect(after).toMatchObject({ year: 2026, today: "2026-12-30", necThresholdCents: NEC_THRESHOLD_CENTS });
    const one = await request(await appFor(orgA)).get(`/api/contractors/${id}`);
    expect(one.body.contractor).toMatchObject({ ytdPaidCents: 800_000, lifetimePaidCents: 800_000 });
  });

  it("card and payment-app money is listed but not counted toward a 1099-NEC", async () => {
    const id = await contractor();
    for (const [method, amountCents] of [["check", 1], ["cash", 10], ["ach", 100], ["wire", 1_000], ["card", 10_000], ["payment_app", 100_000]] as const) {
      expect((await pay(id, { method, amountCents })).status, method).toBe(201);
    }
    expect((await listed(id)).row).toMatchObject({ ytdPaidCents: 111_111, ytdCountedCents: 1_111, lifetimePaidCents: 111_111 });
    const list = await request(await appFor(orgA)).get(`/api/contractors/${id}/payments`);
    expect(list.body.payments).toHaveLength(6);
    expect(list.body.totalCents).toBe(1_111);
  });

  it("counts by the date paid, and starts again on January 1 where the organization is", async () => {
    const id = await contractor();
    await pay(id, { paidAt: "2025-12-31", amountCents: 500 });
    await pay(id, { paidAt: "2026-01-01", amountCents: 7_000 });
    expect((await paymentsOf(id)).map((p) => p.tax_year).sort()).toEqual([2025, 2026]);
    expect((await listed(id)).row).toMatchObject({ ytdPaidCents: 7_000, lifetimePaidCents: 7_500 });

    // 11 pm on December 31 in New York; already January 1 in UTC.
    vi.setSystemTime(new Date("2027-01-01T04:00:00Z"));
    expect(await listed(id)).toMatchObject({ year: 2026, row: { ytdPaidCents: 7_000 } });
    expect(await listed(id, "UTC")).toMatchObject({ year: 2027, row: { ytdPaidCents: 0, lifetimePaidCents: 7_500 } });
    vi.setSystemTime(new Date("2027-01-01T06:00:00Z"));
    expect(await listed(id)).toMatchObject({ year: 2027, row: { ytdPaidCents: 0, lifetimePaidCents: 7_500 } });
  });

  it("a year sent with the payment cannot move it out of the year it was paid", async () => {
    const id = await contractor();
    await pay(id, { taxYear: 2025 });
    expect((await paymentsOf(id))[0].tax_year).toBe(2026);
  });

  it("two clicks on one form save one payment; two forms save two", async () => {
    const id = await contractor();
    const form = randomUUID();
    const [a, b] = await Promise.all([pay(id, { id: form }), pay(id, { id: form })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await paymentsOf(id)).toHaveLength(1);
    expect((await q("SELECT id FROM audit_log WHERE organization_id = $1 AND metadata->>'paymentId' = $2", orgA, form))).toHaveLength(1);
    await pay(id, { id: randomUUID() });
    expect((await listed(id)).row.ytdPaidCents).toBe(1_600_000);
  });

  it("a form changed after it had saved is told what was saved, and nothing is overwritten", async () => {
    const id = await contractor();
    const form = randomUUID();
    await pay(id, { id: form });
    const again = await pay(id, { id: form, amountCents: 900_000 });
    expect(again.status).toBe(409);
    expect(again.body.message).toContain("already saved a payment of $8,000.00 dated 2026-06-10");
    expect((await paymentsOf(id)).map((p) => Number(p.amount_cents))).toEqual([800_000]);
  });

  it("refuses what cannot be a payment, in plain words, and saves nothing", async () => {
    const id = await contractor();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ amountCents: 0 }, /more than \$0/],
      [{ amountCents: -100 }, /more than \$0/],
      [{ amountCents: null }, /Enter the amount/],
      [{ paidAt: "2026-12-31" }, /hasn't happened yet/],
      [{ paidAt: "2026-02-30" }, /isn't on the calendar/],
      [{ paidAt: "" }, /Enter the date/],
      [{ method: undefined }, /Choose how it was paid/],
      [{ method: "barter" }, /Choose how it was paid/],
    ];
    for (const [over, words] of cases) {
      const res = await pay(id, over);
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body.message, JSON.stringify(over)).toMatch(words);
    }
    expect(await paymentsOf(id)).toEqual([]);
    // Today where the organization is counts as today, though the server's day has moved on.
    vi.setSystemTime(new Date("2026-12-31T03:00:00Z"));
    expect((await pay(id, { paidAt: "2026-12-31" })).status).toBe(400);
    expect((await pay(id, { paidAt: "2026-12-30" })).status).toBe(201);
  });

  it("a payment can be taken back once, and the audit log keeps what it said", async () => {
    const id = await contractor();
    const { body } = await pay(id, { memo: "second half of the roof" });
    const url = `/api/contractors/${id}/payments/${body.payment.id}`;
    // Neither another organization nor another contractor's address reaches it.
    expect((await request(await appFor(orgB)).delete(url)).status).toBe(404);
    expect((await request(await appFor(orgA)).delete(`/api/contractors/${await contractor()}/payments/${body.payment.id}`)).status).toBe(404);
    expect((await request(await appFor(orgA)).delete(`/api/contractors/${id}/payments/nope`)).status).toBe(404);
    expect((await listed(id)).row.ytdPaidCents).toBe(800_000);

    expect((await request(await appFor(orgA)).delete(url)).status).toBe(200);
    expect((await listed(id)).row).toMatchObject({ ytdPaidCents: 0, lifetimePaidCents: 0 });
    expect((await request(await appFor(orgA)).delete(url)).status).toBe(404);
    const log = await q("SELECT user_id, changes FROM audit_log WHERE organization_id = $1 AND action = 'delete' AND metadata->>'paymentId' = $2", orgA, body.payment.id);
    expect(log).toHaveLength(1);
    expect(log[0].user_id).toBe(`${tag}-user`);
    expect(log[0].changes.before).toMatchObject({ amountCents: 800_000, paidAt: "2026-06-10", method: "check", memo: "second half of the roof" });
  });

  it("stays in its own organization, on the way in and on the way out", async () => {
    const mine = await contractor();
    const theirs = await contractor(orgB, "Their roofer");
    const form = randomUUID();
    expect((await pay(theirs, { id: form }, orgB)).status).toBe(201);
    expect((await pay(theirs)).status).toBe(404);
    // Their payment's id is not a way to read it or to claim it.
    const clash = await pay(mine, { id: form });
    expect(clash.status).toBe(409);
    expect(JSON.stringify(clash.body)).not.toContain("8,000");
    expect((await listed(mine)).row.ytdPaidCents).toBe(0);
    const peek = await request(await appFor(orgA)).get(`/api/contractors/${theirs}/payments`);
    expect(peek.body.payments).toEqual([]);
  });

  it("is kept apart from the rehab's own costs, and names the project", async () => {
    const id = await contractor();
    const rehab = (await q("INSERT INTO rehabs (organization_id, property_id, name, spent_total_cents) VALUES ($1, $2, '1 Elm', 250000) RETURNING id", orgA, propA))[0].id;
    expect((await pay(id, { rehabId: rehab })).status).toBe(201);
    expect(Number((await q("SELECT spent_total_cents FROM rehabs WHERE id = $1", rehab))[0].spent_total_cents)).toBe(250_000);
    const list = await request(await appFor(orgA)).get(`/api/contractors/${id}/payments`);
    expect(list.body.payments[0].rehabName).toBe("1 Elm");
  });

  it("a payment is linked only to the organization's own project and line item", async () => {
    const id = await contractor();
    const rehab = async (org: number) => {
      const property = (await q("INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Middlesex', 'MA', '0.2', 'owned') RETURNING id", org, randomUUID()))[0].id;
      const rehabId = (await q("INSERT INTO rehabs (organization_id, property_id, name) VALUES ($1, $2, '2 Elm') RETURNING id", org, property))[0].id;
      const rehabLineItemId = (await q("INSERT INTO rehab_line_items (organization_id, rehab_id, category, scope) VALUES ($1, $2, 'roof', 'New roof') RETURNING id", org, rehabId))[0].id;
      return { rehabId, rehabLineItemId };
    };
    const [mine, theirs] = [await rehab(orgA), await rehab(orgB)];
    for (const link of [{ rehabId: theirs.rehabId }, { rehabLineItemId: theirs.rehabLineItemId }, { ...mine, rehabLineItemId: theirs.rehabLineItemId }]) {
      expect((await pay(id, link)).status, Object.keys(link).join()).toBe(404);
    }
    expect(await paymentsOf(id)).toEqual([]);
    expect((await pay(id, mine)).status).toBe(201);
    expect(await paymentsOf(id)).toMatchObject([{ rehab_id: mine.rehabId, rehab_line_item_id: mine.rehabLineItemId }]);
  });

  it("a view-only teammate can read but not record, take back or edit", async () => {
    const id = await contractor();
    const { body } = await pay(id);
    h.role = "viewer";
    expect((await pay(id)).status).toBe(403);
    expect((await request(await appFor(orgA)).delete(`/api/contractors/${id}/payments/${body.payment.id}`)).status).toBe(403);
    expect((await request(await appFor(orgA)).patch(`/api/contractors/${id}`).send({ name: "x" })).status).toBe(403);
    expect((await listed(id)).row).toMatchObject({ name: "Roofer", ytdPaidCents: 800_000 });
  });

  it("an edit keeps the tax ID out of the answer and the log, and a cleared box is stored as nothing", async () => {
    const id = await contractor();
    const res = await request(await appFor(orgA)).patch(`/api/contractors/${id}`).send({
      name: "Marcus", legalEntityName: "", businessName: "Marcus LLC", taxIdEncrypted: "12-3456789", taxIdType: "ein", address: { line1: "9 Oak St" },
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("3456789");
    expect(JSON.stringify(h.logged)).toContain("contractor updated");
    expect(JSON.stringify(h.logged)).not.toContain("3456789");
    const [row] = await q("SELECT * FROM contractors WHERE id = $1", id);
    expect(row).toMatchObject({ name: "Marcus", legal_entity_name: null, business_name: "Marcus LLC", address: { line1: "9 Oak St" } });
    expect(row.tax_id_encrypted).not.toContain("3456789");
    expect((await listed(id)).row.taxIdMasked).toBe("XX-XXX6789");
  });

  it("adding and editing a contractor never send the stored tax ID back", async () => {
    const app = await appFor(orgA);
    const added = await request(app).post("/api/contractors").send({ name: "Dana", taxIdEncrypted: "12-3456789", taxIdType: "ein" });
    expect(added.status).toBe(201);
    const url = `/api/contractors/${added.body.contractor.id}`;
    const answers = { added, edited: await request(app).patch(url).send({ taxIdEncrypted: "98-7654321" }), renamed: await request(app).patch(url).send({ name: "Dana B" }) };
    const [{ tax_id_encrypted: stored }] = await q("SELECT tax_id_encrypted FROM contractors WHERE id = $1", added.body.contractor.id);
    expect(stored).toBeTruthy();
    for (const [which, res] of Object.entries(answers)) {
      expect(res.body.contractor.name, which).toMatch(/^Dana/);
      expect(res.body.contractor, which).not.toHaveProperty("taxIdEncrypted");
      expect(JSON.stringify(res.body), which).not.toContain(stored);
    }
  });
});
