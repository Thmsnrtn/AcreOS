/**
 * Who may do what in an organization — the REAL routes, the REAL role lookup
 * (team_members rows) and a real database. Auth audit (#1099):
 *
 *  - AUTH-1: an admin could mint more admins by invitation (and by asking for
 *    a new link to an owner's admin invitation), though only the owner may
 *    grant admin.
 *  - AUTH-2: a plain member could replace the org's sending credentials —
 *    Twilio, API keys, BYOK channels, email domains and identities, mail
 *    identities, phone numbers, Pax connectors — so the org's texts and email
 *    went out through an account the member controls.
 *  - AUTH-5: a member could send a campaign, though members may not create one.
 *  - AUTH-10: an account with no email on file could accept anyone's invite.
 *
 * Every request a member is refused here would, before this change, have
 * reached a handler that writes. Nothing is sent: invitation email is stubbed,
 * and every admin request carries a body the handler refuses before any
 * outside call.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("teamAuthority.realdb.test.ts");

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      const email = req.header("x-test-email");
      req.user = { id, email: email === "" ? null : email ?? `${id}@team-authority.test` };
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

describe.runIf(realDbAvailable)("team authority (auth audit AUTH-1 / AUTH-2 / AUTH-5 / AUTH-10)", () => {
  const tag = `ta${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const adminId = `${tag}-admin`;
  const memberId = `${tag}-member`;
  const as = (user: string, email?: string) => ({ "x-test-user": user, ...(email !== undefined ? { "x-test-email": email } : {}) });

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;

  const invitations = async () =>
    db.select().from(schema.organizationInvitations).where(orm.eq(schema.organizationInvitations.organizationId, orgId));

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue({} as never);

    app = express();
    app.use(express.json());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    await (await import("../../server/routes-misc")).registerMiscRoutes(app);
    (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);
    (await import("../../server/routes-ai")).registerAIRoutes(app);
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);
    // Mounted exactly as server/routes.ts mounts it.
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app.use("/api/byok", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-byok")).default);

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId, subscriptionTier: "scale", seatCount: 10 } as never)
      .returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values([
      { organizationId: orgId, userId: ownerId, role: "owner", isActive: true },
      { organizationId: orgId, userId: adminId, role: "admin", isActive: true },
      { organizationId: orgId, userId: memberId, role: "member", isActive: true },
    ] as never);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await db.delete(schema.organizationInvitations).where(orm.eq(schema.organizationInvitations.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.teamMembers).where(orm.eq(schema.teamMembers.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  describe("AUTH-1: only the owner makes an admin", () => {
    it("an admin cannot invite an admin, alone or inside a bulk invite; nothing is stored", async () => {
      const one = await request(app).post("/api/organization/invitations").set(as(adminId)).send({ email: `a1.${tag}@example.com`, role: "admin" });
      expect(one.status, JSON.stringify(one.body)).toBe(403);
      const bulk = await request(app)
        .post("/api/organization/invitations")
        .set(as(adminId))
        .send({ invites: [{ email: `m1.${tag}@example.com`, role: "member" }, { email: `a2.${tag}@example.com`, role: "admin" }] });
      expect(bulk.status, JSON.stringify(bulk.body)).toBe(403);
      expect(await invitations()).toHaveLength(0);
    });

    it("an admin still invites a member; the owner invites an admin", async () => {
      const member = await request(app).post("/api/organization/invitations").set(as(adminId)).send({ email: `m2.${tag}@example.com`, role: "member" });
      expect(member.status, JSON.stringify(member.body)).toBe(201);
      const admin = await request(app).post("/api/organization/invitations").set(as(ownerId)).send({ email: `a3.${tag}@example.com`, role: "admin" });
      expect(admin.status, JSON.stringify(admin.body)).toBe(201);
      expect((await invitations()).map((i) => i.role).sort()).toEqual(["admin", "member"]);
    });

    it("an admin cannot get a new link to the owner's admin invitation; the old link keeps working", async () => {
      const adminInvite = (await invitations()).find((i) => i.role === "admin")!;
      const memberInvite = (await invitations()).find((i) => i.role === "member")!;
      const refused = await request(app).post(`/api/organization/invitations/${adminInvite.id}/regenerate`).set(as(adminId)).send({});
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.invitation).toBeUndefined();
      const [after] = (await invitations()).filter((i) => i.id === adminInvite.id);
      expect(after.inviteTokenHash).toBe(adminInvite.inviteTokenHash);

      const ownMember = await request(app).post(`/api/organization/invitations/${memberInvite.id}/regenerate`).set(as(adminId)).send({});
      expect(ownMember.status, JSON.stringify(ownMember.body)).toBe(200);
      const byOwner = await request(app).post(`/api/organization/invitations/${adminInvite.id}/regenerate`).set(as(ownerId)).send({});
      expect(byOwner.status, JSON.stringify(byOwner.body)).toBe(200);
    });
  });

  it("AUTH-10: an account with no email on file cannot accept an invitation", async () => {
    const { hashInviteToken, inviteTokenLast4 } = await import("../../server/utils/inviteTokens");
    const token = `${tag}-noemail-0123456789abcdef`;
    await db.insert(schema.organizationInvitations).values({
      organizationId: orgId,
      email: `ne.${tag}@example.com`,
      role: "member",
      inviteTokenHash: hashInviteToken(token),
      inviteTokenLast4: inviteTokenLast4(token),
      invitedByUserId: ownerId,
      expiresAt: new Date(Date.now() + 86_400_000),
    } as never);
    const stranger = `${tag}-noemail`;
    const res = await request(app).post("/api/organization/invitations/accept").set(as(stranger, "")).send({ token });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const joined = await db
      .select()
      .from(schema.teamMembers)
      .where(orm.and(orm.eq(schema.teamMembers.organizationId, orgId), orm.eq(schema.teamMembers.userId, stranger)));
    expect(joined).toHaveLength(0);
  });

  // 2026-12-31: invitations offered Acquisitions, Marketing and Finance, which
  // have always had a Member's access, and never offered VA.
  describe("roles that mean something", () => {
    const invite = async (role: string, who: string) => {
      const { hashInviteToken, inviteTokenLast4 } = await import("../../server/utils/inviteTokens");
      const token = `${tag}-${who}-0123456789abcdef`;
      await db.insert(schema.organizationInvitations).values({
        organizationId: orgId, email: `${who}@team-authority.test`, role, inviteTokenHash: hashInviteToken(token),
        inviteTokenLast4: inviteTokenLast4(token), invitedByUserId: ownerId, expiresAt: new Date(Date.now() + 86_400_000),
      } as never);
      return request(app).post("/api/organization/invitations/accept").set(as(who)).send({ token });
    };
    const roster = async () => (await request(app).get("/api/team").set(as(ownerId))).body as Array<{ id: number; userId: string; role: string; viewOnlyAssignedLeads: boolean }>;

    it.each(["acquisitions", "marketing", "finance"])("%s can no longer be invited; nothing is stored", async (role) => {
      const before = (await invitations()).length;
      const res = await request(app).post("/api/organization/invitations").set(as(ownerId)).send({ email: `old-${role}.${tag}@example.com`, role });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(await invitations()).toHaveLength(before);
    });

    it("a VA can, and reads only their own leads once they join", async () => {
      const res = await request(app).post("/api/organization/invitations").set(as(ownerId)).send({ email: `va.${tag}@example.com`, role: "va" });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const who = `${tag}-va`;
      expect((await invite("va", who)).body.role).toBe("va");
      expect((await roster()).find((m) => m.userId === who)).toMatchObject({ role: "va", viewOnlyAssignedLeads: true });
    });

    it("an old invitation still works, and joins as the Member it always was", async () => {
      const who = `${tag}-late`;
      const res = await invite("finance", who);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.role).toBe("member");
      const [row] = await db.select().from(schema.teamMembers).where(orm.and(orm.eq(schema.teamMembers.organizationId, orgId), orm.eq(schema.teamMembers.userId, who)));
      expect(row.role).toBe("member");
    });

    it("a teammate already saved with an old label reads as Member and keeps the same access", async () => {
      const who = `${tag}-old`;
      await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: who, role: "marketing", isActive: true } as never);
      const mine = (await roster()).find((m) => m.userId === who)!;
      expect(mine).toMatchObject({ role: "member", viewOnlyAssignedLeads: false });
      const permissions = async (user: string) => (await request(app).get("/api/me/permissions").set(as(user))).body;
      expect(await permissions(who)).toMatchObject({ role: "member", permissions: (await permissions(memberId)).permissions });
      const res = await request(app).patch(`/api/team/${mine.id}/role`).set(as(ownerId)).send({ role: "finance" });
      expect(res.status).toBe(400);
    });
  });

  // One request per credential family. The body is one the handler refuses
  // on its own (missing fields), so an admin's request proves it got PAST the
  // role gate without any outside call; a member's is refused before it.
  const CREDENTIAL_WRITES: Array<[string, string]> = [
    ["POST", "/api/sms/config"],
    ["POST", "/api/settings/save-api-key"],
    ["POST", "/api/integrations/twilio"],
    ["DELETE", "/api/integrations/twilio"],
    ["POST", "/api/email-domains"],
    ["POST", "/api/phone-numbers"],
    ["POST", "/api/email-identities"],
    ["POST", "/api/mail-identities"],
    ["POST", "/api/byok"],
    ["DELETE", "/api/byok/twilio"],
    ["POST", "/api/ai/connectors/mls/connect"],
    ["DELETE", "/api/ai/connectors/mls"],
    ["POST", "/api/webhooks/test"],
  ];

  it.each(CREDENTIAL_WRITES)("AUTH-2: a member is refused %s %s; an admin gets past the role gate", async (method, path) => {
    const send = (user: string) => {
      const r = request(app)[method.toLowerCase() as "post" | "delete"](path).set(as(user));
      return method === "POST" ? r.send({}) : r;
    };
    const byMember = await send(memberId);
    expect(byMember.status, JSON.stringify(byMember.body)).toBe(403);
    const byAdmin = await send(adminId);
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).not.toBe(403);
  });

  it("AUTH-2: the member's refused requests wrote no credential", async () => {
    const { byokCredentials, organizationIntegrations } = schema as unknown as Record<string, any>;
    expect(await db.select().from(byokCredentials).where(orm.eq(byokCredentials.organizationId, orgId))).toHaveLength(0);
    expect(await db.select().from(organizationIntegrations).where(orm.eq(organizationIntegrations.organizationId, orgId))).toHaveLength(0);
  });

  it.each(["send-email", "send-sms", "send-direct-mail"])("AUTH-5: a member cannot %s a campaign; an admin gets past the gate", async (action) => {
    const byMember = await request(app).post(`/api/campaigns/999999999/${action}`).set(as(memberId)).send({});
    expect(byMember.status, JSON.stringify(byMember.body)).toBe(403);
    const byAdmin = await request(app).post(`/api/campaigns/999999999/${action}`).set(as(adminId)).send({});
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).not.toBe(403);
  });
});
