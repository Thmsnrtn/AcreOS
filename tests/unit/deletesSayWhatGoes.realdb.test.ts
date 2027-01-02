/**
 * What a delete takes with it, or keeps, through the real routes against a REAL
 * database: the deals that go with a property, a rehab line, a deleted lead and
 * its way back, and a return address that has been mailed from.
 *
 * SYNTHETIC data only; every run uses its own tagged organization.
 */
import http from "node:http";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WHERE_DELETED_LEADS_ARE } from "@shared/leads/deletedLeads";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("deletesSayWhatGoes.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Record<string, unknown> & { header: (n: string) => string | undefined }, _res: unknown, next: () => void) => {
    const id = req.header("x-test-user") ?? OWNER;
    req.user = { id, email: `${id}@test.test` };
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

const tag = `dswg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const OWNER = `${tag}-owner`;
const HELPER = `${tag}-helper`;
const STRANGER = `${tag}-stranger`;

describe.runIf(realDbAvailable)("what a delete takes with it — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let pool: typeof import("../../server/db").pool;
  let s: typeof import("../../shared/schema");
  let orgId = 0;
  let helper = 0;
  const orgIds: number[] = [];

  beforeAll(async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("the network is refused in this test"); });
    s = await import("../../shared/schema");
    ({ db, pool } = await import("../../server/db"));
    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    const express = (await import("express")).default;
    app = express();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);
    for (const ownerId of [OWNER, STRANGER]) {
      const [org] = await db.insert(s.organizations).values({ name: ownerId, slug: ownerId, ownerId } as never).returning();
      orgIds.push(org.id);
      await db.insert(s.teamMembers).values({ organizationId: org.id, userId: ownerId, role: "owner", isActive: true });
    }
    orgId = orgIds[0];
    const [member] = await db.insert(s.teamMembers).values({ organizationId: orgId, userId: HELPER, role: "admin", isActive: true, viewOnlyAssignedLeads: true }).returning();
    helper = member.id;
  });

  afterAll(async () => {
    await deleteOrgRows(db, orgIds).catch(() => undefined);
    vi.unstubAllGlobals();
    await pool.end();
  });

  const as = (user: string, method: "get" | "post" | "patch" | "delete", path: string) => request(app)[method](path)
    .set("x-test-user", user).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token");

  async function property(organizationId = orgId): Promise<number> {
    const [row] = await db.insert(s.properties).values({
      organizationId, apn: `${tag}-${Math.random().toString(36).slice(2, 9)}`, county: "Navajo", state: "AZ", sizeAcres: "5", status: "owned",
    } as never).returning();
    return row.id;
  }
  async function deal(propertyId: number, status = "offer_sent", organizationId = orgId): Promise<number> {
    const [row] = await db.insert(s.deals).values({ organizationId, propertyId, type: "acquisition", status }).returning();
    return row.id;
  }
  async function paper(dealId: number | null, status: string, expiresAt: Date | null = null): Promise<number> {
    const [row] = await db.insert(s.generatedDocuments).values({
      organizationId: orgId, dealId, name: "Purchase offer", type: "purchase_agreement", content: "Price: $8,000.", status, expiresAt,
    } as never).returning();
    return row.id;
  }
  const preview = async (ids: number[], user = OWNER) => {
    const res = await as(user, "post", "/api/properties/delete-preview").send({ ids });
    expect(res.status, res.text).toBe(200);
    return res.body as { deals: number; closed: number; documentsOut: number; rehabs: number };
  };
  const statuses = async (propertyId: number) => ({
    property: (await db.select({ status: s.properties.status }).from(s.properties).where(eq(s.properties.id, propertyId)))[0].status,
    deals: (await db.select({ status: s.deals.status }).from(s.deals).where(eq(s.deals.propertyId, propertyId)).orderBy(s.deals.id)).map((d) => d.status),
  });
  // 2027-01-02: a rehab project leaves the list with its property, so it is counted and sent too.
  const query = (g: { deals: number; closed: number; documentsOut: number; rehabs: number }) => `deals=${g.deals}&closed=${g.closed}&documentsOut=${g.documentsOut}&rehabs=${g.rehabs}`;

  const rehab = async (propertyId: number, status: "planning" | "deleted" = "planning", organizationId = orgId) =>
    db.insert(s.rehabs).values({ organizationId, propertyId, name: "House", status });

  describe("the deals that go with a property", () => {
    it("the count is what the delete then takes: open, closed, and papers out for signature", async () => {
      const id = await property();
      const open = await deal(id);
      await deal(id, "closed");
      await deal(id, "closing"); // how older rows say closed
      await deal(id, "deleted");
      const other = await deal(await property());
      const out = [await paper(open, "pending_signature"), await paper(open, "partially_signed")];
      const assigned = await paper(null, "pending_signature");
      await db.insert(s.contractAssignments).values({ organizationId: orgId, dealId: open, generatedDocumentId: assigned, status: "sent_for_signature" });
      const kept = [await paper(open, "signed"), await paper(open, "draft"), await paper(other, "pending_signature")];
      // Half signed, then taken back: nobody can sign it any more.
      await paper(open, "partially_signed", new Date(Date.now() - 86_400_000));

      const shown = await preview([id]);
      expect(shown).toEqual({ deals: 3, closed: 2, documentsOut: 3, rehabs: 0 });
      await as(OWNER, "delete", `/api/properties/${id}?${query(shown)}`).expect(204);
      expect(await statuses(id)).toEqual({ property: "deleted", deals: ["deleted", "deleted", "deleted", "deleted"] });
      // A withdrawn paper is one whose links were ended.
      const withdrawn = (await db.select({ id: s.generatedDocuments.id }).from(s.generatedDocuments)
        .where(and(inArray(s.generatedDocuments.id, [...out, assigned, ...kept]), isNotNull(s.generatedDocuments.expiresAt))).orderBy(s.generatedDocuments.id)).map((r) => r.id);
      expect(withdrawn).toEqual([...out, assigned]);
    });

    it("several at once are added up, and one already deleted adds nothing", async () => {
      const [a, b, gone] = [await property(), await property(), await property()];
      await deal(a);
      await deal(b, "closed");
      await deal(gone);
      await db.update(s.properties).set({ status: "deleted" }).where(eq(s.properties.id, gone));
      const shown = await preview([a, b, gone]);
      expect(shown).toEqual({ deals: 2, closed: 1, documentsOut: 0, rehabs: 0 });
      const res = await as(OWNER, "post", "/api/properties/bulk-delete").send({ ids: [a, b, gone], shown });
      expect(res.status, res.text).toBe(200);
      expect(res.body.deletedCount).toBe(2);
      expect((await statuses(a)).deals).toEqual(["deleted"]);
      expect((await statuses(gone)).deals).toEqual(["offer_sent"]);
    });

    it.each(["a deal added", "a deal closed", "a paper sent", "a rehab started"])("%s since the person was asked: nothing is deleted, and the answer says what is true now", async (what) => {
      const id = await property();
      const d = await deal(id);
      const shown = await preview([id]);
      if (what === "a deal added") await deal(id);
      if (what === "a deal closed") await db.update(s.deals).set({ status: "closed" }).where(eq(s.deals.id, d));
      if (what === "a rehab started") await rehab(id);
      if (what === "a paper sent") await paper(d, "pending_signature");
      const before = await statuses(id);
      const now = await preview([id]);
      expect(now).not.toEqual(shown);
      for (const res of [
        await as(OWNER, "delete", `/api/properties/${id}?${query(shown)}`),
        await as(OWNER, "post", "/api/properties/bulk-delete").send({ ids: [id], shown }),
      ]) {
        expect(res.status, res.text).toBe(409);
        expect(res.body.details).toEqual({ code: "DEALS_GOING_CHANGED", now });
        expect(res.body.message).toContain("nothing was deleted");
      }
      expect(await statuses(id)).toEqual(before);
      await as(OWNER, "delete", `/api/properties/${id}?${query(now)}`).expect(204);
    });

    it("a delete that says nothing about deals is refused when there are some, and goes through when there are none", async () => {
      const id = await property();
      await as(OWNER, "delete", `/api/properties/${id}`).expect(204);
      const withDeal = await property();
      await deal(withDeal);
      await as(OWNER, "delete", `/api/properties/${withDeal}`).expect(409);
      await as(OWNER, "post", "/api/properties/bulk-delete").send({ ids: [withDeal] }).expect(409);
      expect((await statuses(withDeal)).property).toBe("owned");
    });

    it("a deal being added while the delete waits is counted", async () => {
      const id = await property();
      const client = await pool.connect();
      let answer: Promise<request.Response>;
      try {
        const me = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        await client.query("BEGIN");
        // The new deal's reference holds the property until it is saved.
        await client.query("INSERT INTO deals (organization_id, property_id, type, status) VALUES ($1, $2, 'acquisition', 'offer_sent')", [orgId, id]);
        answer = as(OWNER, "delete", `/api/properties/${id}?${query({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 })}`).then((r) => r);
        const end = Date.now() + 20_000;
        for (;;) {
          const { rows } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [me]);
          if (rows.length > 0) break;
          if (Date.now() > end) throw new Error("the delete never waited for the property");
          await new Promise((r) => setTimeout(r, 25));
        }
        await client.query("COMMIT");
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
      const res = await answer;
      expect(res.status, res.text).toBe(409);
      expect(res.body.details.now.deals).toBe(1);
      expect(await statuses(id)).toEqual({ property: "owned", deals: ["offer_sent"] });
    });

    it("its rehab project is counted, alone or with several; a deleted one and one already off the list aren't", async () => {
      const [a, b, hadOne, gone] = [await property(), await property(), await property(), await property()];
      for (const id of [a, b, gone]) await rehab(id);
      await rehab(hadOne, "deleted");
      await as(OWNER, "delete", `/api/properties/${gone}?rehabs=1`).expect(204);
      expect(await preview([a])).toEqual({ deals: 0, closed: 0, documentsOut: 0, rehabs: 1 });
      expect(await preview([a], STRANGER)).toEqual({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 });
      const ids = [a, b, hadOne, gone];
      const shown = await preview(ids);
      expect(shown).toEqual({ deals: 0, closed: 0, documentsOut: 0, rehabs: 2 });
      await as(OWNER, "post", "/api/properties/bulk-delete").send({ ids }).expect(409);
      await as(OWNER, "post", "/api/properties/bulk-delete").send({ ids, shown }).expect(200);
      expect((await as(OWNER, "get", "/api/rehabs").expect(200)).body.rehabs.filter((r: { propertyId: number }) => ids.includes(r.propertyId))).toEqual([]);
    });

    it("another organization's property counts as nothing", async () => {
      const id = await property();
      await deal(id);
      expect(await preview([id], STRANGER)).toEqual({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 });
      // Even one a deal of the asking organization names by mistake.
      await deal(id, "offer_sent", orgIds[1]);
      expect(await preview([id], STRANGER)).toEqual({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 });
    });
  });

  describe("a rehab line", () => {
    async function line(spent: number) {
      const [rehab] = await db.insert(s.rehabs).values({ organizationId: orgId, propertyId: await property(), name: "House" } as never).returning();
      const [row] = await db.insert(s.rehabLineItems).values({ organizationId: orgId, rehabId: rehab.id, category: "septic", scope: "Septic repair", spentCents: spent } as never).returning();
      return row;
    }
    const auditOf = async (lineId: string) => (await db.select().from(s.auditLog)
      .where(and(eq(s.auditLog.organizationId, orgId), eq(s.auditLog.entityType, "rehab_line_item"))))
      .filter((r) => (r.metadata as { lineItemId?: string } | null)?.lineItemId === lineId);

    it("what it said stays in the audit log", async () => {
      const row = await line(680_000);
      await as(OWNER, "delete", `/api/rehab-line-items/${row.id}`).expect(200);
      expect(await db.select().from(s.rehabLineItems).where(eq(s.rehabLineItems.id, row.id))).toEqual([]);
      const [entry, ...more] = await auditOf(row.id);
      expect(more).toEqual([]);
      expect(entry).toMatchObject({ action: "delete", userId: OWNER, metadata: { rehabId: row.rehabId } });
      expect((entry.changes as { before: Record<string, unknown> }).before).toMatchObject({ scope: "Septic repair", spentCents: 680_000 });
    });

    it("one with a change order is kept, and the answer says why", async () => {
      const row = await line(0);
      await db.insert(s.rehabChangeOrders).values({ organizationId: orgId, rehabId: row.rehabId, lineItemId: row.id, description: "Bigger tank", amountCents: 100, scheduleImpactDays: 0, recordedBy: OWNER } as never);
      const res = await as(OWNER, "delete", `/api/rehab-line-items/${row.id}`);
      expect(res.status, res.text).toBe(400);
      expect(res.body.message).toContain("1 change order is recorded on this line");
      expect(await db.select().from(s.rehabLineItems).where(eq(s.rehabLineItems.id, row.id))).toHaveLength(1);
      expect(await auditOf(row.id)).toEqual([]);
    });
  });

  describe("a deleted lead", () => {
    async function lead(assignedTo: number | null = null) {
      const [row] = await db.insert(s.leads).values({ organizationId: orgId, firstName: "Dora", lastName: tag, email: "dora@example.com", phone: "5205550123", notes: "private note", assignedTo } as never).returning();
      return row.id;
    }
    const listed = async (user: string) => {
      const res = await as(user, "get", "/api/leads/deleted");
      expect(res.status, res.text).toBe(200);
      return res.body as Array<Record<string, unknown>>;
    };

    it("is listed with only what the list shows, and comes back", async () => {
      const id = await lead();
      await as(OWNER, "delete", `/api/leads/${id}`).expect(204);
      const row = (await listed(OWNER)).find((l) => l.id === id)!;
      expect(Object.keys(row).sort()).toEqual(["city", "deletedAt", "email", "firstName", "id", "lastName", "phone", "state"]);
      expect(row.deletedAt).toBeTruthy();
      await as(OWNER, "patch", `/api/leads/${id}/restore`).expect(200);
      expect((await listed(OWNER)).map((l) => l.id)).not.toContain(id);
      const [after] = await db.select({ deletedAt: s.leads.deletedAt }).from(s.leads).where(eq(s.leads.id, id));
      expect(after.deletedAt).toBeNull();
    });

    it("deleting several says where they are", async () => {
      const res = await as(OWNER, "post", "/api/leads/bulk-delete").send({ ids: [await lead(), await lead()] });
      expect(res.status, res.text).toBe(200);
      expect(res.body.message).toBe(`2 leads deleted. ${WHERE_DELETED_LEADS_ARE}`);
    });

    it("the deleted list and the restores follow the same rules as the Leads page", async () => {
      const [theirs, own] = [await lead(), await lead(helper)];
      await as(OWNER, "post", "/api/leads/bulk-delete").send({ ids: [theirs, own] }).expect(200);
      const ids = (await listed(HELPER)).map((l) => l.id);
      expect(ids).toContain(own);
      expect(ids).not.toContain(theirs);
      await as(HELPER, "post", "/api/leads/restore").send({ ids: [theirs, own] }).expect(403);
      await as(HELPER, "patch", `/api/leads/${theirs}/restore`).expect(404);
      expect((await listed(OWNER)).map((l) => l.id)).toEqual(expect.arrayContaining([theirs, own]));
      await as(HELPER, "patch", `/api/leads/${own}/restore`).expect(200);
      expect((await as(OWNER, "post", "/api/leads/restore").send({ ids: [theirs] }).expect(200)).body).toEqual({ restoredCount: 1 });
    });
  });

  describe("a return address", () => {
    const address = { companyName: "Test Land", addressLine1: "1 Main St", city: "Show Low", state: "AZ", zipCode: "85901", country: "US" };
    async function saved(name: string, isDefault = false) {
      const [row] = await db.insert(s.mailSenderIdentities).values({ organizationId: orgId, name, ...address, status: "verified", isDefault } as never).returning();
      return row.id;
    }

    it("that has been mailed from can be deleted: it is offered nowhere, and the mailing keeps what was printed", async () => {
      const [used, other] = [await saved("Old office", true), await saved("New office")];
      const [order] = await db.insert(s.mailingOrders).values({ organizationId: orgId, mailSenderIdentityId: used, returnAddressSnapshot: address, mailType: "letter", status: "completed" } as never).returning();
      await as(OWNER, "delete", `/api/mail-identities/${used}`).expect(200);

      const list = (await as(OWNER, "get", "/api/mail-identities").expect(200)).body as Array<{ id: number }>;
      expect(list.map((i) => i.id)).toContain(other);
      expect(list.map((i) => i.id)).not.toContain(used);
      await as(OWNER, "get", `/api/mail-identities/${used}`).expect(404);
      await as(OWNER, "delete", `/api/mail-identities/${used}`).expect(404);
      const { storage } = await import("../../server/storage");
      expect(await storage.getDefaultMailSenderIdentity(orgId)).toBeUndefined();
      const [after] = await db.select().from(s.mailingOrders).where(eq(s.mailingOrders.id, order.id));
      expect(after).toMatchObject({ mailSenderIdentityId: used, returnAddressSnapshot: address });
      const [row] = await db.select().from(s.mailSenderIdentities).where(eq(s.mailSenderIdentities.id, used));
      expect(row).toMatchObject({ isActive: false, isDefault: false });
      // One put away while it was still marked as the default is not mailed from either.
      await db.update(s.mailSenderIdentities).set({ isDefault: true }).where(eq(s.mailSenderIdentities.id, used));
      expect(await storage.getDefaultMailSenderIdentity(orgId)).toBeUndefined();
      await db.update(s.mailSenderIdentities).set({ isDefault: false }).where(eq(s.mailSenderIdentities.id, used));
    });

    it("that was deleted can't be made the default again, and asking leaves the default alone", async () => {
      const [gone, current] = [await saved("Gone"), await saved("Current")];
      await as(OWNER, "post", `/api/mail-identities/${current}/set-default`).expect(200);
      await as(OWNER, "delete", `/api/mail-identities/${gone}`).expect(200);
      await as(OWNER, "post", `/api/mail-identities/${gone}/set-default`).expect(404);
      const { storage } = await import("../../server/storage");
      expect((await storage.getDefaultMailSenderIdentity(orgId))?.id).toBe(current);
    });

    it("whose postal check comes back after it was deleted stays as it was", async () => {
      const id = await saved("Checked late");
      const { storage } = await import("../../server/storage");
      const before = (await storage.getMailSenderIdentity(orgId, id))!;
      await as(OWNER, "delete", `/api/mail-identities/${id}`).expect(200);
      const { recordReturnAddressCheck } = await import("../../server/services/mail/returnAddress");
      await recordReturnAddressCheck(orgId, before, { status: "failed" } as never);
      const [row] = await db.select({ status: s.mailSenderIdentities.status }).from(s.mailSenderIdentities).where(eq(s.mailSenderIdentities.id, id));
      expect(row.status).toBe("verified");
    });
  });
});
