/**
 * Creating a document, acknowledging a property alert, deciding a proposed
 * change and logging a call each record who did it. An account's id is a
 * random UUID, and these four turned it into a number first. A UUID as a whole
 * is no number, so an alert could never be acknowledged and a call was logged
 * under nobody. Read by its leading digits, a UUID that starts with a letter
 * (3 in 8) is no number either, so those accounts could never create a
 * document or decide a change; the others were recorded as whoever has that
 * number.
 *
 * Real routes, real database. Sign-in and the organization are stood in for.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("whoDidItIsAPerson.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const actor = vi.hoisted(() => ({ org: 0, user: "" }));
type Fake = { user?: unknown; organization?: unknown; organizationId?: number };
vi.mock("../../server/auth", async (original) => {
  const signIn = (req: Fake, _res: unknown, next: () => void) => { req.user = { id: actor.user }; next(); };
  return { ...(await original<object>()), isAuthenticated: signIn, requireFounder: signIn };
});
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Fake, _res: unknown, next: () => void) => {
    req.organization = { id: actor.org };
    req.organizationId = actor.org;
    next();
  },
}));

const tag = `who${Math.random().toString(36).slice(2, 10)}`;
const tail = `${Date.now().toString(16).slice(-6)}-1111-4222-8333-${Date.now().toString().slice(-12).padStart(12, "0")}`;
/** An account's id is a UUID: this one starts with a letter, that one with digits. */
const LETTER_FIRST = `ab${tail}`;
const DIGIT_FIRST = `71${tail}`;
const STRANGER = `ee${tail}`;

let app: express.Express;
let schema: typeof import("@shared/schema");
let db: typeof import("../../server/db")["db"];
let org = 0;
let property = 0;
let lead = 0;
let template = 0;
const memberOf: Record<string, number> = {};
const inbox: number[] = [];

describe.runIf(realDbAvailable)("who did it is a person, not a number read off their sign-in id", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 200_000 });

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    [{ id: org }] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: LETTER_FIRST } as never).returning({ id: schema.organizations.id });
    actor.org = org;
    for (const userId of [LETTER_FIRST, DIGIT_FIRST]) {
      const [m] = await db.insert(schema.teamMembers).values({ organizationId: org, userId, role: "admin", isActive: true } as never).returning({ id: schema.teamMembers.id });
      memberOf[userId] = m.id;
    }
    [{ id: property }] = await db.insert(schema.properties).values({ organizationId: org, apn: tag, county: "Harris", state: "TX", sizeAcres: "1" } as never).returning({ id: schema.properties.id });
    [{ id: lead }] = await db.insert(schema.leads).values({ organizationId: org, type: "seller", firstName: "Pat", lastName: tag } as never).returning({ id: schema.leads.id });
    [{ id: template }] = await db.insert(schema.documentTemplates).values({ organizationId: org, name: `${tag} letter`, type: "letter", category: "other", content: "Hello {{name}}", variables: [] } as never).returning({ id: schema.documentTemplates.id });

    app = express();
    app.use(express.json());
    const { registerDocSystemRoutes } = await import("../../server/routes-doc-system");
    const { registerLeadRoutes } = await import("../../server/routes-leads");
    const { registerRosyRiverRoutes } = await import("../../server/routes-rosy-river");
    registerDocSystemRoutes(app);
    registerLeadRoutes(app);
    registerRosyRiverRoutes(app);
    (await import("../../server/routes-ai-operations")).registerAIOperationsRoutes(app);
    app.use("/api/portfolio-sentinel", (await import("../../server/routes-portfolio-sentinel")).default);
  }, 200_000);

  afterAll(async () => {
    if (!org) return;
    if (inbox.length) await db.delete(schema.decisionsInboxItems).where(inArray(schema.decisionsInboxItems.id, inbox));
    for (const t of [schema.generatedDocuments, schema.documentTemplates, schema.portfolioAlerts, schema.agentTasks, schema.leadActivities, schema.leads, schema.properties, schema.teamMembers]) {
      await db.delete(t).where(eq(t.organizationId, org));
    }
  });

  describe.each([["an id that starts with a letter", LETTER_FIRST], ["an id that starts with digits", DIGIT_FIRST]])("signed in with %s", (_label, userId) => {
    it("creates a document from a template, and records who made it", async () => {
      actor.user = userId;
      const res = await request(app).post("/api/generated-documents").send({ templateId: template, variables: { name: "Pat" } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const [row] = await db.select().from(schema.generatedDocuments).where(eq(schema.generatedDocuments.id, res.body.id));
      expect(row.content).toContain("Hello Pat");
      expect([row.generatedBy, row.createdBy]).toEqual([userId, null]);
    });

    it("acknowledges a property alert, as that member of the team", async () => {
      actor.user = userId;
      const [alert] = await db.insert(schema.portfolioAlerts).values({ organizationId: org, propertyId: property, alertType: "tax_due", title: tag }).returning();
      const res = await request(app).patch(`/api/portfolio-sentinel/alerts/${alert.id}/ack`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [row] = await db.select().from(schema.portfolioAlerts).where(eq(schema.portfolioAlerts.id, alert.id));
      expect([row.status, row.acknowledgedBy]).toEqual(["acknowledged", memberOf[userId]]);
    });

    // 2026-12-23: the portfolio page's own route took the person from the request's body.
    it("acknowledges it through the portfolio page's route too, whoever the request says it is", async () => {
      actor.user = userId;
      const [alert] = await db.insert(schema.portfolioAlerts).values({ organizationId: org, propertyId: property, alertType: "tax_due", title: tag }).returning();
      const someoneElse = userId === LETTER_FIRST ? DIGIT_FIRST : LETTER_FIRST;
      const res = await request(app).patch(`/api/ai/portfolio/alerts/${alert.id}`).send({ action: "acknowledge", userId: String(memberOf[someoneElse]) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [row] = await db.select().from(schema.portfolioAlerts).where(eq(schema.portfolioAlerts.id, alert.id));
      expect([row.status, row.acknowledgedBy]).toEqual(["acknowledged", memberOf[userId]]);
    });

    it("logs a call to a lead, and the reply on it, under that member of the team", async () => {
      actor.user = userId;
      await db.delete(schema.leadActivities).where(eq(schema.leadActivities.leadId, lead));
      const res = await request(app).post(`/api/leads/${lead}/contact-event`).send({ channel: "phone", outcome: "warm" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = await db.select().from(schema.leadActivities).where(eq(schema.leadActivities.leadId, lead));
      expect(rows.map((r) => [r.type, r.performedBy]).sort()).toEqual([["phone_outcome", memberOf[userId]], ["phone_response", memberOf[userId]]]);
    });

    it("the founder can approve a proposed change, and the decision keeps their id", async () => {
      actor.user = userId;
      const [task] = await db.insert(schema.agentTasks).values({ organizationId: org, agentType: "code_proposal", input: { simulationMode: true }, requiresReview: true }).returning();
      const [item] = await db.insert(schema.decisionsInboxItems).values({ itemType: "agent_code_proposal", sophieAnalysis: tag, recommendedAction: "approve", recommendedActionLabel: "Approve", actionPayload: { agentTaskId: task.id } } as never).returning();
      inbox.push(item.id);
      const res = await request(app).patch(`/api/founder/proposed-changes/${task.id}`).send({ decision: "approve" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [row] = await db.select().from(schema.agentTasks).where(eq(schema.agentTasks.id, task.id));
      expect([row.requiresReview, row.reviewedBy]).toEqual([false, null]);
      const [decided] = await db.select().from(schema.decisionsInboxItems).where(eq(schema.decisionsInboxItems.id, item.id));
      expect([decided.status, decided.resolvedBy]).toEqual(["approved", userId]);
    });
  });

  it("someone who is not on the team is recorded as nobody, and nothing fails", async () => {
    actor.user = STRANGER;
    const [alert] = await db.insert(schema.portfolioAlerts).values({ organizationId: org, propertyId: property, alertType: "tax_due", title: tag }).returning();
    expect((await request(app).patch(`/api/portfolio-sentinel/alerts/${alert.id}/ack`)).status).toBe(200);
    const [row] = await db.select().from(schema.portfolioAlerts).where(eq(schema.portfolioAlerts.id, alert.id));
    expect([row.status, row.acknowledgedBy]).toEqual(["acknowledged", null]);
  });
});
