/**
 * Pax records a subdivision plan change — developer / subdivider bar item (c),
 * the record-change half, "plan" (real database).
 *
 *   record_subdivision_plan_change is the Pax twin of PATCH /api/plans/:planId
 *   for the plan's status, name and notes. It sits in APPROVAL_REQUIRED_TOOLS:
 *   Pax's call only parks an ask, and the customer's tap replays it through
 *   the same executor the approval route uses (executeApprovedAsk). Proven here:
 *
 *   - twin: on two identical plans, the route and the approved tool store the
 *     same status, name and notes, leave the drawing and version alone, and
 *     hand the same lifecycle event inputs to emitPlanStatusChange;
 *   - an unapproved call changes NOTHING and starts no event;
 *   - stricter than the route, on purpose: a recorded plan moved back to
 *     another status, a plan whose parcel is deleted, and a change that
 *     changes nothing are refused — the first two are shapes the route writes;
 *   - another account's plan, a parcel under a redeemable tax position and
 *     malformed asks are refused, and nothing is changed;
 *   - the result shows what each change replaced.
 *
 * emitPlanStatusChange is replaced by a recorder, so no automation runs and
 * nothing is sent. Every row is SYNTHETIC. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

const { emitted } = vi.hoisted(() => ({ emitted: [] as unknown[][] }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/subdivisionEvents", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitPlanStatusChange: (...a: unknown[]) => {
    emitted.push(a);
  },
}));

useRealDb("paxRecordSubdivisionPlanChange");

const tag = `planchg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const USER = `u-${tag}`;
const DRAWING = {
  type: "FeatureCollection",
  features: [{ type: "Feature", geometry: { type: "Polygon", coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] }, properties: { kind: "lot", lotNumber: "1", areaAcres: 2 } }],
};

describeReal("record_subdivision_plan_change — Pax changes a plan only on a tap (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org = 0;
  let otherOrg = 0;
  let orgRow: any;
  let n = 0;

  const newParent = async (orgId = org, extra: Record<string, unknown> = {}) =>
    (
      await db
        .insert(schema.properties)
        .values({
          organizationId: orgId, apn: `SYNTHETIC-${tag}-${++n}`, state: "TX", county: "Travis", sizeAcres: "10",
          status: "owned", address: "1 Synthetic Rd", ...extra,
        } as any)
        .returning()
    )[0].id as number;

  const newPlan = async (parentId: number, orgId = org, extra: Record<string, unknown> = {}) =>
    (
      await db
        .insert(schema.subdivisionPlans)
        .values({
          organizationId: orgId, parentParcelId: parentId, name: `SYNTHETIC plan ${tag}`, status: "draft",
          geojson: DRAWING, lotCount: 1, notes: "Original notes", ...extra,
        } as any)
        .returning()
    )[0] as any;

  const planRow = async (id: string) => {
    const { eq } = drizzle;
    return (await db.select().from(schema.subdivisionPlans).where(eq(schema.subdivisionPlans.id, id)))[0] as any;
  };

  const routeApp = async (orgId: number) => {
    const { registerSubdivisionPlanRoutes } = await import("../../server/routes-subdivision-plans");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Plan change", settings: {} };
      req.organizationId = orgId;
      req.user = { id: USER };
      next();
    });
    registerSubdivisionPlanRoutes(a);
    return a;
  };

  /** Pax's call, then the customer's tap through the approval route's own executor. */
  const askThenTap = async (args: Record<string, unknown>) => {
    const { executeTool } = await import("../../server/ai/tools");
    const asked = await executeTool("record_subdivision_plan_change", { ...args }, orgRow, { userId: USER, origin: "chat" });
    const pendingActionId = (asked.data as any)?.pendingActionId as number | undefined;
    const { approvePendingAction } = await import("../../server/services/approvalKernel");
    const { executeApprovedAsk } = await import("../../server/services/paxAskExecutors");
    const tapped = pendingActionId
      ? await approvePendingAction({
          organizationId: org,
          pendingActionId,
          approvedByUserId: USER,
          execute: (toolName, frozen) => executeApprovedAsk(toolName, frozen, { org: orgRow, userId: USER, pendingActionId, sourceRef: null }),
        })
      : null;
    return { asked, tapped };
  };

  const direct = async (orgId: number, args: Record<string, unknown>) => {
    const { paxRecordSubdivisionPlanChange } = await import("../../server/ai/planChangeTools");
    return paxRecordSubdivisionPlanChange(orgId, args);
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    drizzle = await import("drizzle-orm");
    ({ db } = await import("../../server/db"));
    const newOrg = async (t: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `SYNTHETIC plan change ${t} ${tag}`, slug: `plan-change-${t}-${tag}`, ownerId: `plan-change-${t}-${tag}` })
          .returning()
      )[0];
    orgRow = await newOrg("book");
    org = orgRow.id;
    otherOrg = (await newOrg("other")).id;
    // The tapping user is the account's owner, so the replay's role gate passes.
    await db.insert(schema.teamMembers).values({ organizationId: org, userId: USER, role: "owner", isActive: true } as never);
  });

  beforeEach(() => {
    emitted.length = 0;
  });

  afterAll(async () => {
    const { sql } = drizzle;
    for (const id of [org, otherOrg].filter(Boolean)) {
      // One literal statement per table, so the raw-SQL column gate can read each.
      await db.execute(sql`DELETE FROM notifications WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM pax_sends WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM pending_actions WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM team_members WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM tax_certificates WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM subdivision_plans WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
  });

  it("twin: the approved tool stores what the route stores and hands the same event inputs on", async () => {
    const byRoute = await newPlan(await newParent());
    const byPax = await newPlan(await newParent());
    const change = { status: "county_submitted", name: "SYNTHETIC Plan B — 8 lots", notes: "Submitted to planning on the 3rd." };

    const res = await request(await routeApp(org)).patch(`/api/plans/${byRoute.id}`).send(change);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const { tapped } = await askThenTap({ plan_id: byPax.id, ...change });
    expect(tapped?.outcome, JSON.stringify(tapped)).toBe("executed");

    const [r, p] = [await planRow(byRoute.id), await planRow(byPax.id)];
    for (const k of ["status", "name", "notes", "versionNumber", "lotCount", "organizationId"] as const) {
      expect(p[k], k).toEqual(r[k]);
    }
    expect(p.status).toBe("county_submitted");
    expect(p.versionNumber).toBe(1);
    expect(p.geojson).toEqual(DRAWING);
    expect(new Date(p.updatedAt).getTime()).toBeGreaterThan(new Date(byPax.updatedAt).getTime());

    // Both hand emitPlanStatusChange the same pre-image, post-image, parcel label and parent.
    expect(emitted).toHaveLength(2);
    const [fromRoute, fromPax] = emitted as any[];
    expect(fromPax[0]).toBe("draft");
    expect(fromPax[0]).toBe(fromRoute[0]);
    for (const k of ["status", "name", "lotCount", "organizationId"]) expect(fromPax[1][k], k).toEqual(fromRoute[1][k]);
    expect(fromPax[1].id).toBe(byPax.id);
    expect(fromPax[2]).toEqual(fromRoute[2]);
    expect(fromPax[2]).toEqual({ address: "1 Synthetic Rd", county: "Travis", state: "TX" });
    expect(fromPax[3]).toEqual({ parentParcelId: byPax.parentParcelId });

    // The result shows what was replaced.
    const result = (tapped as any).result;
    const text = JSON.stringify(result);
    expect(text).toContain('"status":{"from":"draft","to":"county_submitted"}');
    expect(text).toContain('"notes":{"from":"Original notes","to":"Submitted to planning on the 3rd."}');
  });

  it("an unapproved call parks an ask, changes nothing and starts no event", async () => {
    const plan = await newPlan(await newParent());
    const { executeTool } = await import("../../server/ai/tools");
    const asked = await executeTool("record_subdivision_plan_change", { plan_id: plan.id, status: "recorded" }, orgRow, { userId: USER, origin: "chat" });
    expect(asked.success).toBe(true);
    expect((asked.data as any)?.pendingApproval).toBe(true);
    const after = await planRow(plan.id);
    expect(after.status).toBe("draft");
    expect(new Date(after.updatedAt).getTime()).toBe(new Date(plan.updatedAt).getTime());
    expect(emitted).toHaveLength(0);
    // Ask-before at every stance, not only under the account's send stance.
    const { APPROVAL_REQUIRED_TOOLS } = await import("../../server/services/approvalKernel");
    expect(APPROVAL_REQUIRED_TOOLS.has("record_subdivision_plan_change")).toBe(true);
  });

  it("a recorded plan is not moved back — where the route would move it — but its notes can change", async () => {
    const plan = await newPlan(await newParent(), org, { status: "recorded" });
    const back = await direct(org, { plan_id: plan.id, status: "draft" });
    expect(back.ok).toBe(false);
    expect((await planRow(plan.id)).status).toBe("recorded");

    const noted = await direct(org, { plan_id: plan.id, notes: "Recorded at book 12, page 40." });
    expect(noted.ok, JSON.stringify(noted)).toBe(true);
    expect((await planRow(plan.id)).notes).toBe("Recorded at book 12, page 40.");
    // A notes-only change on a recorded plan is no transition: the emitter sees recorded → recorded.
    expect((emitted.at(-1) as any[])[0]).toBe("recorded");
    expect((emitted.at(-1) as any[])[1].status).toBe("recorded");

    // The route, for the record, moves it back.
    const res = await request(await routeApp(org)).patch(`/api/plans/${plan.id}`).send({ status: "draft" });
    expect(res.status).toBe(200);
    expect((await planRow(plan.id)).status).toBe("draft");
  });

  it("a change that changes nothing is refused, and the update stamp does not move", async () => {
    const plan = await newPlan(await newParent());
    const out = await direct(org, { plan_id: plan.id, status: "draft", name: plan.name, notes: "Original notes" });
    expect(out.ok).toBe(false);
    expect(new Date((await planRow(plan.id)).updatedAt).getTime()).toBe(new Date(plan.updatedAt).getTime());
    expect(emitted).toHaveLength(0);
  });

  it("a plan of a deleted parcel is refused — where the route would change it", async () => {
    const parent = await newParent(org, { status: "deleted" });
    const plan = await newPlan(parent);
    const out = await direct(org, { plan_id: plan.id, status: "abandoned" });
    expect(out.ok).toBe(false);
    expect((await planRow(plan.id)).status).toBe("draft");
    expect(emitted).toHaveLength(0);

    const res = await request(await routeApp(org)).patch(`/api/plans/${plan.id}`).send({ status: "abandoned" });
    expect(res.status).toBe(200);
    expect((await planRow(plan.id)).status).toBe("abandoned");
  });

  it("another account's plan and a parcel under a redeemable tax position are refused", async () => {
    const theirs = await newPlan(await newParent(otherOrg), otherOrg);
    expect((await direct(org, { plan_id: theirs.id, status: "abandoned" })).ok).toBe(false);
    expect((await planRow(theirs.id)).status).toBe("draft");
    // Another account's plan row naming OUR live parcel: only the plan's account check can refuse it.
    const theirsOnOurs = await newPlan(await newParent(), otherOrg);
    expect((await direct(org, { plan_id: theirsOnOurs.id, status: "abandoned" })).ok).toBe(false);
    expect((await planRow(theirsOnOurs.id)).status).toBe("draft");

    const heldParent = await newParent();
    const held = await newPlan(heldParent);
    await db.insert(schema.taxCertificates).values({
      organizationId: org, state: "OH", county: "Franklin", apn: `SYNTHETIC-${tag}-held`, saleType: "redeemable_deed", saleDate: "2024-06-01",
      purchaseAmountCents: 100_000, redemptionDeadline: "2099-06-01", deadlineSource: "operator_entered", status: "active", propertyId: heldParent,
    } as never);
    const out = await direct(org, { plan_id: held.id, status: "engineer_review" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("Changing a subdivision plan");
    expect((await planRow(held.id)).status).toBe("draft");
    expect(emitted).toHaveLength(0);
  });

  it("malformed asks are refused before anything is written", async () => {
    const plan = await newPlan(await newParent());
    for (const args of [
      { plan_id: "not-a-uuid", status: "recorded" },
      { plan_id: plan.id },
      { plan_id: plan.id, status: "approved" },
      { plan_id: plan.id, name: "   " },
      { plan_id: plan.id, name: "x".repeat(121) },
      { plan_id: plan.id, notes: 42 },
      { plan_id: plan.id, notes: "x".repeat(4001) },
    ]) {
      const out = await direct(org, args as any);
      expect(out.ok, JSON.stringify(args).slice(0, 120)).toBe(false);
    }
    // An ask that names nothing to change says so, rather than reading as "already says that".
    expect(JSON.stringify(await direct(org, { plan_id: plan.id }))).toContain("names no status, name or notes");
    const after = await planRow(plan.id);
    expect(after.status).toBe("draft");
    expect(after.name).toBe(plan.name);
    expect(new Date(after.updatedAt).getTime()).toBe(new Date(plan.updatedAt).getTime());
    expect(emitted).toHaveLength(0);
  });
});
