/**
 * What a workflow does with a real run, on a real database:
 *  - turned off, a waiting run ends and nothing more goes out;
 *  - edited while a run waits, that run neither repeats nor skips a step;
 *  - a name nothing can fill in is never sent;
 *  - "Update record" with a field that does not exist is refused;
 *  - a notice carries the title it was given;
 *  - every Pax skill the builder offers gets what it needs to run.
 *
 * Only the email provider is replaced. SYNTHETIC data. Skips without
 * ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import type { WorkflowAction, WorkflowTriggerEvent } from "@shared/schema";

useRealDb("workflowRunsDoWhatTheyShow.realdb.test.ts");

const H = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({ emailService: { sendEmail: H.sendEmail } }));

const tag = `wfr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const LATER = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

describe.runIf(realDbAvailable)("workflow runs (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let engine: typeof import("../../server/services/workflow-engine").workflowEngine;
  let orgId = 0;
  let leadId = 0;
  let userId = "";

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    ({ storage } = await import("../../server/storage"));
    ({ workflowEngine: engine } = await import("../../server/services/workflow-engine"));
    const { users } = await import("@shared/models/auth");
    userId = `${tag}-u`;
    [{ id: orgId }] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: userId }).returning();
    await db.insert(users).values({ id: userId, email: `${tag}@example.test` });
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId, role: "owner", isActive: true });
    [{ id: leadId }] = await db
      .insert(s.leads)
      .values({ organizationId: orgId, type: "seller", firstName: "Ada", lastName: "Reed", email: "ada@example.test", phone: "5125550100", status: "new" })
      .returning();
  }, 120_000);

  beforeEach(() => {
    H.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: "m", attempts: 1 });
  });

  afterAll(async () => {
    if (!db) return;
    const { users } = await import("@shared/models/auth");
    await db.execute(sql`DELETE FROM workflow_runs WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id = ${orgId})`);
    await deleteOrgRows(db, [orgId]);
    await db.delete(s.organizations).where(eq(s.organizations.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
    const { pool } = await import("../../server/db");
    await pool.end();
  }, 120_000);

  const mail = (id: string, subject = id): WorkflowAction => ({ id, type: "send_email", config: { to: "ada@example.test", subject, body: "hello" } });
  const wait: WorkflowAction = { id: "wait", type: "delay", config: { delayMinutes: 3 * 1440 } };
  const make = (actions: WorkflowAction[], isActive = true, event: WorkflowTriggerEvent = "lead.created") =>
    storage.createWorkflow({ organizationId: orgId, name: tag, trigger: { event }, actions, isActive });
  const leadEvent = async () => {
    const lead = (await storage.getLead(orgId, leadId))!;
    return { event: "lead.created" as const, entityType: "lead", entityId: leadId, data: { ...lead } as Record<string, unknown> };
  };
  const start = async (wf: Awaited<ReturnType<typeof make>>) => engine.executeWorkflow(wf, await leadEvent());
  const row = async (id: number) => (await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, id)))[0];
  /** Make one parked run due and let the real sweep pick it up. */
  const sweep = async (runId: number) => {
    await db.update(s.workflowRuns).set({ resumeAt: new Date(0) }).where(eq(s.workflowRuns.id, runId));
    const claimed = await storage.claimWaitingWorkflowRun(runId);
    if (claimed) await engine.resumeWorkflowRun(claimed);
  };
  const subjects = () => H.sendEmail.mock.calls.map(([m]) => m.subject);

  describe("turned off", () => {
    const expectStopped = async (runId: number) => {
      const r = await row(runId);
      expect(r.status).toBe("stopped");
      expect(r.error).toBe("Stopped because this workflow was turned off. The steps that were left did not run.");
      expect(r.resumeAt).toBeNull();
      expect(r.completedAt).not.toBeNull();
      expect(r.executionLog?.map((e) => e.status)).toEqual(["completed", "skipped", "skipped"]);
    };

    it.each([
      ["the switch", (id: number) => storage.toggleWorkflow(orgId, id, false)],
      ["a save that turns it off", (id: number) => storage.updateWorkflow(id, { isActive: false }, orgId)],
    ])("%s ends a waiting run, and turning it back on does not revive it", async (_label, turnOff) => {
      const wf = await make([mail("first"), wait, mail("second")]);
      const run = await start(wf);
      expect(run.status).toBe("waiting");
      expect(subjects()).toEqual(["first"]);

      await turnOff(wf.id);
      await expectStopped(run.id);
      await storage.toggleWorkflow(orgId, wf.id, true);
      expect((await storage.getDueWaitingWorkflowRuns(LATER, 1000)).map((r) => r.id)).not.toContain(run.id);
      expect(await storage.claimWaitingWorkflowRun(run.id)).toBeFalsy();
      await expectStopped(run.id);
      expect(subjects()).toEqual(["first"]);
    });

    it("only ends its own workflow's runs, and a plain edit ends none", async () => {
      const [a, b] = [await make([mail("a1"), wait, mail("a2")]), await make([mail("b1"), wait, mail("b2")])];
      const [ra, rb] = [await start(a), await start(b)];
      await storage.updateWorkflow(a.id, { name: "renamed" }, orgId);
      expect((await row(ra.id)).status).toBe("waiting");
      await storage.toggleWorkflow(orgId, a.id, false);
      expect((await row(ra.id)).status).toBe("stopped");
      expect((await row(rb.id)).status).toBe("waiting");
    });

    it("a run being picked up at that moment sends nothing", async () => {
      const wf = await make([mail("first"), wait, mail("second")]);
      const run = await start(wf);
      const claimed = (await storage.claimWaitingWorkflowRun(run.id))!;
      await storage.toggleWorkflow(orgId, wf.id, false);
      await engine.resumeWorkflowRun(claimed);
      await expectStopped(run.id);
      expect(subjects()).toEqual(["first"]);
    });

    it("and it ends there even while Pax is paused, rather than waiting again", async () => {
      const { users } = await import("@shared/models/auth");
      const wf = await make([mail("first"), wait, mail("second")]);
      const run = await start(wf);
      const claimed = (await storage.claimWaitingWorkflowRun(run.id))!;
      await storage.toggleWorkflow(orgId, wf.id, false);
      const [me] = await db.select({ prefs: users.autonomyPreferences }).from(users).where(eq(users.id, userId));
      await db.update(users).set({ autonomyPreferences: { ...me.prefs, pax: { pausedUntil: LATER.toISOString() } } }).where(eq(users.id, userId));
      try {
        const { getPaxControls } = await import("../../server/services/paxControls");
        expect((await getPaxControls(orgId)).paused).toBe(true);
        await engine.resumeWorkflowRun(claimed);
      } finally {
        await db.update(users).set({ autonomyPreferences: me.prefs }).where(eq(users.id, userId));
      }
      await expectStopped(run.id);
    });

    it("switched off between two steps, the next step does not run; the same inside a branch", async () => {
      const branch: WorkflowAction = {
        id: "branch",
        type: "conditional",
        config: { condition: { field: "firstName", operator: "eq", value: "Ada" }, ifTrue: [mail("in-1"), mail("in-2")] },
      } as unknown as WorkflowAction;
      for (const [actions, sent] of [
        [[mail("one"), mail("two")], ["one"]],
        [[mail("one"), wait, mail("two")], ["one"]],
        [[branch, mail("after")], ["in-1"]],
      ] as const) {
        H.sendEmail.mockClear();
        const wf = await make([...actions]);
        H.sendEmail.mockImplementationOnce(async () => {
          await storage.toggleWorkflow(orgId, wf.id, false);
          return { success: true, messageId: "m", attempts: 1 };
        });
        const run = await start(wf);
        expect(subjects()).toEqual(sent);
        expect((await row(run.id)).status).toBe("stopped");
      }
    });

    it("a deleted workflow sends nothing more", async () => {
      const wf = await make([mail("one"), mail("two")]);
      H.sendEmail.mockImplementationOnce(async () => {
        await storage.deleteWorkflow(wf.id, orgId);
        return { success: true, messageId: "m", attempts: 1 };
      });
      await start(wf).catch(() => undefined);
      expect(subjects()).toEqual(["one"]);
    });

    it("a run started on purpose while it is off still finishes, wait included", async () => {
      const wf = await make([mail("first"), wait, mail("second")], false);
      const run = await start(wf);
      expect(run.status).toBe("waiting");
      await sweep(run.id);
      expect((await row(run.id)).status).toBe("completed");
      expect(subjects()).toEqual(["first", "second"]);
    });
  });

  describe("edited while a run waits", () => {
    const [A, B, C] = [mail("A"), mail("B"), mail("C")];

    it.each([
      ["a step added in front", [mail("new"), A, wait, B, C]],
      ["the first step removed", [wait, B, C]],
      ["the rest reordered", [A, wait, C, B]],
      ["a waiting step reworded", [A, wait, mail("B", "changed"), C]],
      ["everything after the wait removed", [A, wait]],
    ])("%s: the run finishes with the steps it started with", async (_label, edited) => {
      const wf = await make([A, wait, B, C]);
      const run = await start(wf);
      await storage.updateWorkflow(wf.id, { actions: edited }, orgId);
      await sweep(run.id);
      expect(subjects()).toEqual(["A", "B", "C"]);
      const done = await row(run.id);
      expect(done.status).toBe("completed");
      expect(done.executionLog?.map((e) => [e.actionId, e.status])).toEqual([["A", "completed"], ["wait", "completed"], ["B", "completed"], ["C", "completed"]]);
    });

    it("a run parked before steps were kept is matched by step, not by position", async () => {
      const wf = await make([A, wait, B, C]);
      const run = await start(wf);
      await db.execute(sql`UPDATE workflow_runs SET resume_state = resume_state - 'actions' - 'startedWhileOff' WHERE id = ${run.id}`);
      await storage.updateWorkflow(wf.id, { actions: [mail("new"), A, wait, C] }, orgId);
      await sweep(run.id);
      expect(subjects()).toEqual(["A", "C"]);
      const done = await row(run.id);
      expect(done.status).toBe("completed");
      expect(done.executionLog?.map((e) => [e.actionId, e.status])).toEqual([["A", "completed"], ["wait", "completed"], ["B", "skipped"], ["C", "completed"]]);
      expect(JSON.stringify(done.executionLog)).toContain("removed from the workflow while the run was waiting");
    });
  });

  describe("names", () => {
    it("the lead's details arrive filled in, under either spelling, before and after a wait", async () => {
      const wf = await make([
        wait,
        { id: "m", type: "send_email", config: { to: "{{lead.email}}", subject: "Welcome {{lead.firstName}}!", body: "{{ lead.lastName }} / {{firstName}}" } },
      ]);
      const run = await start(wf);
      await sweep(run.id);
      expect((await row(run.id)).error).toBeNull();
      expect(H.sendEmail.mock.calls[0][0]).toMatchObject({ to: "ada@example.test", subject: "Welcome Ada!", text: expect.stringContaining("Reed / Ada") });
    });

    it.each<[string, WorkflowAction]>([
      ["to", { id: "x", type: "send_email", config: { to: "{{lead.emial}}", subject: "s", body: "b" } }],
      ["subject", { id: "x", type: "send_email", config: { to: "ada@example.test", subject: "{{lead.emial}}", body: "b" } }],
      ["body", { id: "x", type: "send_email", config: { to: "ada@example.test", subject: "s", body: "{{lead.emial}}" } }],
      ["task title", { id: "x", type: "create_task", config: { title: "{{lead.emial}}" } }],
      ["task description", { id: "x", type: "create_task", config: { title: "t", description: "{{lead.emial}}" } }],
      ["notice title", { id: "x", type: "send_notification", config: { title: "{{lead.emial}}", message: "m" } }],
      ["notice message", { id: "x", type: "send_notification", config: { message: "{{lead.emial}}" } }],
      ["new value", { id: "x", type: "update_record", config: { entityType: "lead", updates: { notes: "{{lead.emial}}" } } }],
    ])("a name nothing fills in (%s) fails the step, says which, and nothing goes out", async (_where, action) => {
      const counts = async () => [
        (await db.select().from(s.tasks).where(eq(s.tasks.organizationId, orgId))).length,
        (await storage.getNotifications(orgId, userId)).length,
        (await storage.getLead(orgId, leadId))!.notes,
      ];
      const before = await counts();
      const run = await start(await make([action]));
      expect(run.status).toBe("failed");
      expect(run.error).toMatch(/^Step 1 failed: .*\{\{lead\.emial\}\}/);
      expect(H.sendEmail).not.toHaveBeenCalled();
      expect(await counts()).toEqual(before);
    });
  });

  describe("update record", () => {
    const update = async (updates: Record<string, unknown>) =>
      start(await make([{ id: "u", type: "update_record", config: { entityType: "lead", updates } }]));

    it.each(["stauts", "field", "", "organizationId", "outreachLanguage", "constructor"])("refuses the field %j and changes nothing", async (field) => {
      const before = await storage.getLead(orgId, leadId);
      const run = await update({ source: "changed", [field]: "x" });
      expect(run.status).toBe("failed");
      expect(run.error).toContain(`Nothing was updated: "${field}" is not a field a workflow can change on a lead.`);
      expect(await storage.getLead(orgId, leadId)).toEqual(before);
    });

    it("refuses a step that names no field", async () => {
      expect((await update({})).error).toContain("does not name a field");
    });

    it("writes a real field, with names filled in", async () => {
      expect((await update({ notes: "Met {{lead.firstName}}" })).status).toBe("completed");
      expect((await storage.getLead(orgId, leadId))!.notes).toBe("Met Ada");
    });

    it("every field the builder suggests can be written", async () => {
      const { WORKFLOW_UPDATE_FIELDS } = await import("@shared/workflows/workflowFields");
      const { unwritableRecordFields } = await import("../../server/services/workflowRecordFields");
      for (const [record, fields] of Object.entries(WORKFLOW_UPDATE_FIELDS)) {
        expect(fields.length, record).toBeGreaterThan(0);
        expect(unwritableRecordFields(record, Object.fromEntries(fields.map((f) => [f, "x"]))), record).toEqual([]);
      }
    });
  });

  it("a notice carries its own title, with a plain one when it was left empty", async () => {
    await start(await make([
      { id: "n1", type: "send_notification", config: { title: "Call {{lead.firstName}}", message: "titled" } },
      { id: "n2", type: "send_notification", config: { message: "untitled" } },
    ]));
    const bell = await storage.getNotifications(orgId, userId);
    expect(bell.find((n) => n.message === "titled")?.title).toBe("Call Ada");
    expect(bell.find((n) => n.message === "untitled")?.title).toBe("Workflow Notification");
  });

  describe("Pax skills", () => {
    it("each one offered is registered and is handed what it needs by a bare step", async () => {
      const { workflowSkillOptions } = await import("../../server/services/workflowSkills");
      const { skillRegistry } = await import("../../server/services/agent-skills");
      const options = workflowSkillOptions();
      expect(options.map((o) => o.id)).toContain("scoreLead");
      expect(options.map((o) => o.id)).not.toContain("enrichLead");
      const run = vi.spyOn(skillRegistry, "executeSkill").mockResolvedValue({ success: true, data: {}, message: "ok" });
      try {
        for (const o of options) {
          expect(o.records.length, o.id).toBeGreaterThan(0);
          for (const record of o.records) {
            for (const id of [o.id, ...o.aliases]) {
              run.mockClear();
              const result = await engine.executeAction(
                { id: "k", type: "run_agent_skill", config: { skillId: id } },
                { organizationId: orgId, triggerData: { event: `${record}.created` as WorkflowTriggerEvent, entityType: record, entityId: 7, data: {} }, variables: {} },
              );
              expect(run.mock.calls[0]?.[0], id).toBe(o.id);
              expect(skillRegistry.getSkillById(o.id)!.inputSchema.safeParse(run.mock.calls[0][1]).success, `${id} on a ${record}`).toBe(true);
              expect(result, id).toMatchObject({ skillExecuted: true });
            }
          }
        }
      } finally {
        run.mockRestore();
      }
    });

    it("scoring a lead really scores it", async () => {
      const run = await start(await make([{ id: "k", type: "run_agent_skill", config: { skillId: "scoreLead" } }]));
      expect(run.error).toBeFalsy();
      expect(run.status).toBe("completed");
    });
  });
});
