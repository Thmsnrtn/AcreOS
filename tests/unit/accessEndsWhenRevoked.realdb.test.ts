/**
 * Access that could not be taken back — the REAL routes against a real
 * database (risk-auth audit #1099):
 *
 *  - AUTH-6: no route ever set team_members.isActive=false, so an employee who
 *    had left kept reading every lead, deal and borrower (demotion to viewer
 *    still reads everything). DELETE /api/team/:id now ends it; accepting a
 *    new invitation restores it.
 *  - AUTH-8: a shared deal link (7 days, public) could not be revoked, any
 *    member could mint one, and its URL was built from the request's Host
 *    header.
 *  - AUTH-9: a note's borrower-portal token was taken from the create body,
 *    so a lender could choose a guessable token such as "42".
 *
 * The removal cases end with the removed member's own next request, because
 * that is the property: the row being marked inactive proves nothing if the
 * member still reaches the organization.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("accessEndsWhenRevoked.realdb.test.ts");

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: req.header("x-test-email") ?? `${id}@access-ends.test` };
      next();
    },
  };
});
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/teamInviteEmail", () => ({
  sendTeamInviteEmails: async (req: { invites: Array<{ invitationId: number }> }) =>
    req.invites.map((i) => ({ invitationId: i.invitationId, status: "simulated" })),
}));
vi.mock("../../server/services/inviteRateLimit", () => ({
  checkInviteCreateLimit: async () => ({ allowed: true, limit: 100, retryAfterSeconds: 0 }),
  checkInviteAcceptLimit: async () => ({ allowed: true }),
}));

describe.runIf(realDbAvailable)("access ends when it is taken back (AUTH-6 / AUTH-8 / AUTH-9)", () => {
  const tag = `aer${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const adminId = `${tag}-admin`;
  const admin2Id = `${tag}-admin2`;
  const memberId = `${tag}-member`;
  const leaverId = `${tag}-leaver`;
  const viewerId = `${tag}-viewer`;
  const as = (user: string, email?: string) => ({ "x-test-user": user, ...(email ? { "x-test-email": email } : {}) });

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let dealId = 0;
  const rowOf = async (userId: string) =>
    (await db.select().from(schema.teamMembers).where(orm.and(orm.eq(schema.teamMembers.organizationId, orgId), orm.eq(schema.teamMembers.userId, userId))))[0];

  beforeAll(async () => {
    process.env.APP_URL = "https://app.acreos.test";
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue({} as never);

    app = express();
    app.use(express.json());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    (await import("../../server/routes-closing")).registerClosingRoutes(app);

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId, subscriptionTier: "scale", seatCount: 10 } as never)
      .returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values(
      [
        [ownerId, "owner"],
        [adminId, "admin"],
        [admin2Id, "admin"],
        [memberId, "member"],
        [leaverId, "member"],
        [viewerId, "viewer"],
      ].map(([userId, role]) => ({ organizationId: orgId, userId, role, isActive: true, email: `${userId}@access-ends.test` })) as never,
    );
    const { sql } = orm;
    const p = await db.execute(sql`INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${orgId}, ${tag}, 'X', 'MA', '1') RETURNING id`);
    const propertyId = Number((p as unknown as { rows: Array<{ id: number }> }).rows[0].id);
    const d = await db.execute(sql`INSERT INTO deals (organization_id, property_id, type) VALUES (${orgId}, ${propertyId}, 'acquisition') RETURNING id`);
    dealId = Number((d as unknown as { rows: Array<{ id: number }> }).rows[0].id);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const { sql } = orm;
    // A removed member's next request provisions an org of their own.
    const own = await db.execute(sql`SELECT id FROM organizations WHERE owner_id LIKE ${tag + "-%"}`).catch(() => ({ rows: [] }));
    const ids = [orgId, ...((own as unknown as { rows: Array<{ id: number }> }).rows ?? []).map((r) => Number(r.id))].filter(Boolean);
    const byOrg = [schema.sharedDealLinks, schema.notes, schema.deals, schema.properties, schema.organizationInvitations, schema.activityLog, schema.teamMembers];
    for (const id of ids) {
      for (const t of byOrg) await db.delete(t).where(orm.eq(t.organizationId, id)).catch(() => undefined);
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, id)).catch(() => undefined);
    }
    await pool.end();
  });

  describe("AUTH-6: removing a teammate", () => {
    it("a member cannot remove anyone; an admin cannot remove the owner, another admin, or themselves", async () => {
      const leaver = await rowOf(leaverId);
      const byMember = await request(app).delete(`/api/team/${leaver.id}`).set(as(memberId));
      expect(byMember.status, JSON.stringify(byMember.body)).toBe(403);
      expect((await request(app).delete(`/api/team/${(await rowOf(ownerId)).id}`).set(as(adminId))).status).toBe(403);
      expect((await request(app).delete(`/api/team/${(await rowOf(admin2Id)).id}`).set(as(adminId))).status).toBe(403);
      expect((await request(app).delete(`/api/team/${(await rowOf(adminId)).id}`).set(as(adminId))).status).toBe(400);
      for (const id of [leaverId, ownerId, admin2Id, adminId]) expect((await rowOf(id)).isActive, id).toBe(true);
    });

    it("VACUITY: before removal the leaver's request reaches the organization and its roster", async () => {
      const res = await request(app).get("/api/team").set(as(leaverId));
      expect(res.status).toBe(200);
      expect(res.body.map((m: { userId: string }) => m.userId)).toContain(ownerId);
    });

    it("an admin removes a member, and the member's next request no longer reaches the organization", async () => {
      const leaver = await rowOf(leaverId);
      const res = await request(app).delete(`/api/team/${leaver.id}`).set(as(adminId));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await rowOf(leaverId)).isActive).toBe(false);

      const after = await request(app).get("/api/team").set(as(leaverId));
      expect(after.status).toBe(200);
      const seen = after.body.map((m: { userId: string }) => m.userId);
      expect(seen).not.toContain(ownerId);
      expect(seen).not.toContain(memberId);
      const share = await request(app).post(`/api/deals/${dealId}/share`).set(as(leaverId));
      expect(share.status, JSON.stringify(share.body)).toBe(404); // the deal is not in any org they reach
    });

    it("the owner can remove an admin; removing someone already removed changes nothing", async () => {
      const res = await request(app).delete(`/api/team/${(await rowOf(admin2Id)).id}`).set(as(ownerId));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await rowOf(admin2Id)).isActive).toBe(false);
      const again = await request(app).delete(`/api/team/${(await rowOf(leaverId)).id}`).set(as(ownerId));
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ id: (await rowOf(leaverId)).id, isActive: false });
    });

    it("a new invitation, accepted, gives the removed member access again at the role it names", async () => {
      const { hashInviteToken, inviteTokenLast4 } = await import("../../server/utils/inviteTokens");
      const token = `${tag}-back-0123456789abcdef`;
      await db.insert(schema.organizationInvitations).values({
        organizationId: orgId,
        email: `${leaverId}@access-ends.test`,
        role: "viewer",
        inviteTokenHash: hashInviteToken(token),
        inviteTokenLast4: inviteTokenLast4(token),
        invitedByUserId: ownerId,
        expiresAt: new Date(Date.now() + 86_400_000),
      } as never);
      const res = await request(app).post("/api/organization/invitations/accept").set(as(leaverId)).send({ token });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await rowOf(leaverId);
      expect(row.isActive).toBe(true);
      expect(row.role).toBe("viewer");
      const rows = await db.select().from(schema.teamMembers).where(orm.and(orm.eq(schema.teamMembers.organizationId, orgId), orm.eq(schema.teamMembers.userId, leaverId)));
      expect(rows).toHaveLength(1);
    });
  });

  describe("AUTH-8: shared deal links", () => {
    it("a viewer cannot mint a link; a member can, and its URL is built from APP_URL, not the Host header", async () => {
      const refused = await request(app).post(`/api/deals/${dealId}/share`).set(as(viewerId));
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      const res = await request(app).post(`/api/deals/${dealId}/share`).set(as(memberId)).set("Host", "evil.example");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.url).toBe(`https://app.acreos.test/shared/deal/${res.body.token}`);
    });

    it("revoking ends every live link for the deal at once", async () => {
      const second = await request(app).post(`/api/deals/${dealId}/share`).set(as(memberId));
      const tokens = (await db.select().from(schema.sharedDealLinks).where(orm.eq(schema.sharedDealLinks.dealId, dealId))).map((l) => l.token);
      expect(tokens).toHaveLength(2);
      expect(tokens).toContain(second.body.token);
      for (const t of tokens) expect((await request(app).get(`/api/shared/deal/${t}`)).status, "VACUITY: live before revoke").toBe(200);

      expect((await request(app).delete(`/api/deals/${dealId}/share`).set(as(viewerId))).status).toBe(403);
      const revoke = await request(app).delete(`/api/deals/${dealId}/share`).set(as(memberId));
      expect(revoke.status, JSON.stringify(revoke.body)).toBe(200);
      expect(revoke.body.revoked).toBe(2);
      for (const t of tokens) expect((await request(app).get(`/api/shared/deal/${t}`)).status).toBe(404);
    });
  });

  it("AUTH-9: a note's portal token is minted by the server, whatever the create asks for", async () => {
    const { storage } = await import("../../server/storage");
    const note = await storage.createNote({
      organizationId: orgId,
      originalPrincipal: "10000",
      currentBalance: "10000",
      interestRate: "9",
      termMonths: 60,
      monthlyPayment: "207.58",
      startDate: new Date("2026-12-01"),
      firstPaymentDate: new Date("2027-01-01"),
      status: "pending",
      accessToken: "42",
    } as never);
    expect(note.accessToken).not.toBe("42");
    expect(note.accessToken).toMatch(/^note_[0-9a-f]{64}$/);
  });
});
