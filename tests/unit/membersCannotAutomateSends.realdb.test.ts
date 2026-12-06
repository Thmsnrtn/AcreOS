/**
 * A workflow that sends is a send: who may build, run or remove one — the
 * REAL routes, the REAL role lookup (team_members rows) and a real database.
 *
 * Auth audit (#1099), outside its scope. A workflow's `send_email` step emails
 * a contact from the org's connected account, and a `run_agent_skill` step can
 * run skills that send email, start a collection sequence or spend credits.
 * No workflow route checked a role, so a member — who may not create or send
 * a campaign — could build such a workflow, turn it on, test-run it (a test
 * run executes the steps) or install a sending template live.
 *
 * Now (workflowCanSend, shared/workflows/workflowCanSend.ts — the server and
 * the workflow screen read the same rule):
 *   - a workflow with a step that can send or spend needs canCreateCampaign
 *     to create, edit, turn on, test-run, install or delete;
 *   - a workflow that acts only inside AcreOS (tasks, record updates, team
 *     notifications, delays) stays open to every role;
 *   - every role may turn any workflow OFF.
 *
 * Population: a parse of every route registration in server/ — every handler
 * that creates, edits, toggles, deletes or test-runs a workflow must call the
 * gate (refuseUnlessMaySend). A parse, so a call named only in a comment does
 * not count.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { workflowCanSend } from "../../shared/workflows/workflowCanSend";
import { WORKFLOW_ACTION_TYPES } from "../../shared/schema";

useRealDb("membersCannotAutomateSends.realdb.test.ts");

// The population tests parse every route registration in server/.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@workflow-authority.test` };
      next();
    },
  };
});

const ROOT = path.resolve(__dirname, "../..");

const SEND = [{ type: "send_email", config: { to: "{{lead.email}}", subject: "Hi", body: "Hello" } }];
const SKILL = [{ type: "run_agent_skill", config: { skillId: "sendEmail" } }];
const QUIET = [{ type: "create_task", config: { title: "Call back" } }];
const NESTED_SEND = [
  { type: "conditional", config: { condition: { field: "x", operator: "eq", value: 1 }, ifTrue: QUIET, ifFalse: SEND } },
];
const TRIGGER = { event: "lead_created" };

describe("workflowCanSend — the rule", () => {
  it("every declared step type is either internal or presumed to send", () => {
    // Pinned here on purpose: widening the internal allowlist in the rule
    // must also be a decision written in this test.
    const INTERNAL = new Set(["create_task", "update_record", "send_notification", "delay"]);
    for (const t of WORKFLOW_ACTION_TYPES) {
      expect(workflowCanSend([{ type: t, config: {} }]), t).toBe(!INTERNAL.has(t));
    }
    // The two that reach outside AcreOS send.
    expect(workflowCanSend([{ type: "send_email", config: {} }])).toBe(true);
    expect(workflowCanSend([{ type: "run_agent_skill", config: {} }])).toBe(true);
  });

  it("reads both branches of a conditional, and presumes the unknown sends", () => {
    expect(workflowCanSend(QUIET)).toBe(false);
    expect(workflowCanSend(NESTED_SEND)).toBe(true);
    expect(workflowCanSend([{ type: "conditional", config: { ifTrue: SKILL } }])).toBe(true);
    expect(workflowCanSend([{ type: "a_step_added_later", config: {} }])).toBe(true);
    expect(workflowCanSend([null])).toBe(true);
    expect(workflowCanSend({ type: "send_email" })).toBe(true);
    expect(workflowCanSend(undefined)).toBe(false);
  });

  it("the shipped templates include both kinds (so the gate is exercised on real templates)", async () => {
    const { LAND_INVESTING_WORKFLOW_TEMPLATES } = await import("../../server/services/workflow-engine");
    const kinds = new Set(LAND_INVESTING_WORKFLOW_TEMPLATES.map((t) => workflowCanSend(t.actions)));
    expect(kinds.has(true), "no shipped template sends").toBe(true);
  });
});

// ── The population, by parse ────────────────────────────────────────────────

const WORKFLOW_WRITES = new Set(["createWorkflow", "updateWorkflow", "deleteWorkflow", "toggleWorkflow", "testWorkflow"]);
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "__tests__") continue;
      out.push(...listTs(p));
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") && !e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

describe("the population of routes that write or run a workflow", () => {
  const found: Array<{ key: string; writes: string[]; gated: boolean }> = [];
  let registrations = 0;
  for (const abs of listTs(path.join(ROOT, "server"))) {
    const text = fs.readFileSync(abs, "utf8");
    if (!/\.(get|post|put|patch|delete)\(/.test(text)) continue;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        METHODS.has(n.expression.name.text) &&
        n.arguments.length >= 2 &&
        ts.isStringLiteralLike(n.arguments[0]) &&
        n.arguments[0].text.startsWith("/")
      ) {
        registrations++;
        const writes: string[] = [];
        let gated = false;
        const inner = (m: ts.Node) => {
          if (ts.isCallExpression(m)) {
            const c = m.expression;
            const name = ts.isPropertyAccessExpression(c) ? c.name.text : ts.isIdentifier(c) ? c.text : "";
            if (WORKFLOW_WRITES.has(name)) writes.push(name);
            if (name === "refuseUnlessMaySend") gated = true;
          }
          ts.forEachChild(m, inner);
        };
        for (const a of n.arguments.slice(1)) inner(a);
        if (writes.length) found.push({ key: `${n.expression.name.text.toUpperCase()} ${n.arguments[0].text}`, writes, gated });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  it("reads the whole server (vacuity floors)", () => {
    expect(registrations).toBeGreaterThan(1500);
    const seen = new Set(found.flatMap((f) => f.writes));
    for (const w of WORKFLOW_WRITES) expect(seen, `no route calls ${w}`).toContain(w);
    expect(found.length).toBeGreaterThanOrEqual(6);
  });

  it("every route that writes or runs a workflow calls the gate", () => {
    expect(found.filter((f) => !f.gated).map((f) => f.key)).toEqual([]);
  });
});

// ── The behaviour, on the real routes ───────────────────────────────────────

describe.runIf(realDbAvailable)("members cannot build, run or remove a sending workflow", () => {
  const tag = `wa${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const adminId = `${tag}-admin`;
  const memberId = `${tag}-member`;
  const as = (user: string) => ({ "x-test-user": user });

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;

  const seed = async (actions: unknown, isActive: boolean) => {
    const [w] = await db
      .insert(schema.workflows)
      .values({ organizationId: orgId, name: `${tag}-wf`, trigger: TRIGGER, actions, isActive } as never)
      .returning();
    return w.id;
  };
  const row = async (id: number) => (await db.select().from(schema.workflows).where(orm.eq(schema.workflows.id, id)))[0];

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue({} as never);

    app = express();
    app.use(express.json());
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);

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
      const ids = (await db.select({ id: schema.workflows.id }).from(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId))).map((w) => w.id);
      if (ids.length) await db.delete(schema.workflowRuns).where(orm.inArray(schema.workflowRuns.workflowId, ids)).catch(() => undefined);
      await db.delete(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.teamMembers).where(orm.eq(schema.teamMembers.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  const refused = (r: request.Response) => {
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body.details?.requiredPermission).toBe("canCreateCampaign");
  };

  it("create: a member is refused a sending workflow (direct, by skill, or nested); nothing is stored", async () => {
    for (const actions of [SEND, SKILL, NESTED_SEND]) {
      refused(await request(app).post("/api/workflows").set(as(memberId)).send({ name: `${tag}-m`, trigger: TRIGGER, actions }));
    }
    const rows = await db.select().from(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId));
    expect(rows).toHaveLength(0);
  });

  it("create: a member may build a workflow that acts only inside AcreOS; an admin may build a sending one", async () => {
    const quiet = await request(app).post("/api/workflows").set(as(memberId)).send({ name: `${tag}-q`, trigger: TRIGGER, actions: QUIET });
    expect(quiet.status, JSON.stringify(quiet.body)).toBe(201);
    const sending = await request(app).post("/api/workflows").set(as(adminId)).send({ name: `${tag}-s`, trigger: TRIGGER, actions: SEND });
    expect(sending.status, JSON.stringify(sending.body)).toBe(201);
  });

  it("edit: a member cannot edit a sending workflow, nor add a send step to a quiet one; may rename a quiet one", async () => {
    const sending = await seed(SEND, false);
    refused(await request(app).put(`/api/workflows/${sending}`).set(as(memberId)).send({ name: "renamed" }));
    expect((await row(sending)).name).toBe(`${tag}-wf`);

    const quiet = await seed(QUIET, false);
    refused(await request(app).put(`/api/workflows/${quiet}`).set(as(memberId)).send({ actions: SEND }));
    expect(workflowCanSend((await row(quiet)).actions)).toBe(false);

    const ok = await request(app).put(`/api/workflows/${quiet}`).set(as(memberId)).send({ name: "renamed" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const byAdmin = await request(app).put(`/api/workflows/${sending}`).set(as(adminId)).send({ name: "renamed" });
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
  });

  it("toggle: a member cannot turn a sending workflow on, but may turn any workflow off", async () => {
    const off = await seed(SEND, false);
    refused(await request(app).post(`/api/workflows/${off}/toggle`).set(as(memberId)).send({ isActive: true }));
    // No body: the route flips it, so an off workflow would turn on.
    refused(await request(app).post(`/api/workflows/${off}/toggle`).set(as(memberId)).send({}));
    expect((await row(off)).isActive).toBe(false);

    const on = await seed(SEND, true);
    const stop = await request(app).post(`/api/workflows/${on}/toggle`).set(as(memberId)).send({ isActive: false });
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    expect((await row(on)).isActive).toBe(false);

    const byAdmin = await request(app).post(`/api/workflows/${off}/toggle`).set(as(adminId)).send({ isActive: true });
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
  });

  it("test run: a member cannot run a sending workflow (a test run executes its steps)", async () => {
    const sending = await seed(SKILL, false);
    refused(await request(app).post(`/api/workflows/${sending}/test`).set(as(memberId)).send({}));
    const runs = await db.select().from(schema.workflowRuns).where(orm.eq(schema.workflowRuns.workflowId, sending));
    expect(runs).toHaveLength(0);
  });

  it("delete: a member cannot remove a sending workflow; may remove a quiet one", async () => {
    const sending = await seed(SEND, true);
    refused(await request(app).delete(`/api/workflows/${sending}`).set(as(memberId)));
    expect(await row(sending)).toBeDefined();
    const quiet = await seed(QUIET, true);
    const ok = await request(app).delete(`/api/workflows/${quiet}`).set(as(memberId));
    expect(ok.status, JSON.stringify(ok.body)).toBe(204);
  });

  it("template install: a member cannot install a sending template live; an admin can", async () => {
    const { LAND_INVESTING_WORKFLOW_TEMPLATES } = await import("../../server/services/workflow-engine");
    const template = LAND_INVESTING_WORKFLOW_TEMPLATES.find((t) => workflowCanSend(t.actions))!;
    const before = (await db.select().from(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId))).length;
    refused(await request(app).post(`/api/workflow-templates/${template.id}/install`).set(as(memberId)).send({}));
    expect((await db.select().from(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId))).length).toBe(before);
    const byAdmin = await request(app).post(`/api/workflow-templates/${template.id}/install`).set(as(adminId)).send({});
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(201);
  });
});
