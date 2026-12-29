/**
 * Saving an edited sequence changes its steps in one write, and people
 * part-way through it keep their place. SYNTHETIC data, own organization.
 *
 * The dialog used to delete every step and add them again, one request each. An
 * enrollment due in between found no step and was marked completed, so its
 * follow-ups never went out; and a step added or removed early on moved
 * everyone enrolled to the wrong message.
 *
 * The real route, the real processor and a real database. The one thing
 * replaced is the send itself, which records the message; nothing goes out.
 */
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("sequenceEditKeepsPlaces.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: "sek-user" }; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => { req.organization = h.org; req.organizationId = h.org.id; next(); },
}));
vi.mock("../../server/utils/permissions", async (original) => ({
  ...(await original<object>()),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const tag = `sek${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let app: express.Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let storage: typeof import("../../server/storage").storage;
let processor: typeof import("../../server/services/sequenceProcessor").sequenceProcessorService;
const orgIds: number[] = [];
let sent: string[] = [];
let duringSend: (() => Promise<unknown>) | null = null;

type Step = { id?: number; content: string; [k: string]: unknown };
const words = (content: string) => ({ delayDays: 2, channel: "email", subject: "Hello", content, conditionType: "always", conditionDays: null });
const save = (id: number, steps: unknown, fields: object = {}) => request(app).put(`/api/sequences/${id}`).send({ name: "Follow up", isActive: true, ...fields, steps });

async function sequence(...contents: string[]) {
  const [seq] = await db.insert(s.campaignSequences).values({ organizationId: h.org.id, name: "Follow up", isActive: true }).returning();
  const steps = await db.insert(s.sequenceSteps)
    .values(contents.map((c, i) => ({ ...words(c), sequenceId: seq.id, stepNumber: i + 1 }))).returning();
  return { id: seq.id, steps: steps.sort((a, b) => a.stepNumber - b.stepNumber) as Step[] };
}
async function enroll(sequenceId: number, currentStep: number, status = "active", on: Pick<typeof db, "insert"> = db) {
  const [lead] = await on.insert(s.leads).values({ organizationId: h.org.id, firstName: "Dana", lastName: tag, email: `${tag}@example.test` } as never).returning();
  const [row] = await on.insert(s.sequenceEnrollments)
    .values({ sequenceId, leadId: lead.id, currentStep, status, nextStepScheduledAt: new Date(Date.now() - 60_000) }).returning();
  return row.id;
}
const row = async (id: number) => (await db.select().from(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.id, id)))[0];
/** The due list's row for one enrollment, and then the processor's own work on it. */
const dueRow = async (id: number) => (await storage.getEnrollmentsDueForProcessing()).find((e) => e.id === id)!;
const run = async (id: number, due?: Awaited<ReturnType<typeof dueRow>>) => processor.processEnrollment(due ?? (await dueRow(id)));

describe.runIf(realDbAvailable)("editing a sequence people are enrolled in", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    ({ storage } = await import("../../server/storage"));
    ({ sequenceProcessorService: processor } = await import("../../server/services/sequenceProcessor"));
    for (const n of ["a", "b"]) {
      const [org] = await db.insert(s.organizations).values({ name: `${tag}${n}`, slug: `${tag}${n}`, ownerId: `${tag}${n}` } as never).returning();
      orgIds.push(org.id);
    }
    h.org = { id: orgIds[0] };
    app = express();
    app.use(express.json());
    const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
    registerCampaignRoutes(app);
    vi.spyOn(processor, "sendStep").mockImplementation(async (_e, step) => {
      sent.push(step.content);
      await duringSend?.();
      return { status: "sent" };
    });
  });
  beforeEach(() => { sent = []; duringSend = null; h.org = { id: orgIds[0] }; });
  afterAll(async () => {
    for (const org of orgIds) {
      for (const seq of await db.select({ id: s.campaignSequences.id }).from(s.campaignSequences).where(eq(s.campaignSequences.organizationId, org))) {
        await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.sequenceId, seq.id));
        await db.delete(s.sequenceSteps).where(eq(s.sequenceSteps.sequenceId, seq.id));
      }
    }
    await deleteOrgRows(db, orgIds);
    for (const org of orgIds) await db.delete(s.organizations).where(eq(s.organizations.id, org)).catch(() => undefined);
  });

  it("new words on a step keep the step, and an enrollment due while saving is not completed", async () => {
    const seq = await sequence("one", "two", "three");
    const e = await enroll(seq.id, 1);
    // Every state the database is in while the save runs: the steps are never missing.
    let saving = true;
    const seen = new Set<number>();
    const watch = (async () => { while (saving) seen.add((await storage.getSequenceSteps(h.org.id, seq.id)).length); })();
    const res = await save(seq.id, seq.steps.map(({ id, content }) => ({ id, ...words(content === "two" ? "two, better" : content) })), { name: "Renamed" });
    saving = false;
    await watch;
    expect(res.status, res.text).toBe(200);
    expect(res.body.name).toBe("Renamed");
    expect([...seen]).toEqual([3]);
    const after = await storage.getSequenceSteps(h.org.id, seq.id);
    expect(after.map((x) => [x.id, x.stepNumber, x.content])).toEqual([
      [seq.steps[0].id, 1, "one"], [seq.steps[1].id, 2, "two, better"], [seq.steps[2].id, 3, "three"],
    ]);
    await run(e);
    expect(sent).toEqual(["two, better"]);
    expect(await row(e)).toMatchObject({ status: "active", currentStep: 2 });
  });

  it("a step added before someone's place is not sent to them, and nothing is sent twice or skipped", async () => {
    const seq = await sequence("one", "two", "three");
    const early = await enroll(seq.id, 0);
    const part = await enroll(seq.id, 1);
    const paused = await enroll(seq.id, 2, "paused");
    const [one, two, three] = seq.steps.map(({ id, content }) => ({ id, ...words(content) }));
    expect((await save(seq.id, [words("intro"), one, two, three])).status).toBe(200);
    expect((await row(early)).currentStep).toBe(0);
    expect((await row(part)).currentStep).toBe(2);
    expect((await row(paused)).currentStep).toBe(3);
    await run(part);
    expect(sent).toEqual(["two"]);
  });

  it("removing a step someone was already past does not cost them the next one", async () => {
    const seq = await sequence("one", "two", "three");
    const e = await enroll(seq.id, 2);
    const waiting = await enroll(seq.id, 0);
    expect((await save(seq.id, seq.steps.slice(1).map(({ id, content }) => ({ id, ...words(content) })))).status).toBe(200);
    expect((await row(e)).currentStep).toBe(1);
    expect((await row(waiting)).currentStep).toBe(0);
    await run(e);
    expect(sent).toEqual(["three"]);
  });

  // 2026-12-29: the single-step delete used to move places as well. A page
  // opened before the one-save dialog deletes every step and adds them again,
  // so each delete moved people back until everyone was at the start.
  it.each(["active", "paused"])("a page opened before this shipped can't send anyone back to the start (%s)", async (status) => {
    const seq = await sequence("one", "two", "three");
    const e = await enroll(seq.id, 2, status);
    // What that page sends, in its order. It stops at the first refusal.
    expect((await request(app).put(`/api/sequences/${seq.id}`).send({ name: "Renamed", isActive: true })).status).toBe(200);
    const res = await request(app).delete(`/api/sequences/${seq.id}/steps/${seq.steps[0].id}`);
    expect(res.status, res.text).toBe(409);
    expect(res.body.message).toMatch(/Refresh the page/);
    expect((await storage.getSequenceSteps(h.org.id, seq.id)).map((x) => x.content)).toEqual(["one", "two", "three"]);
    expect(await row(e)).toMatchObject({ status, currentStep: 2 });
    if (status === "active") {
      await run(e);
      expect(sent).toEqual(["three"]);
    }
  });

  it("a step can be deleted on its own once nobody is enrolled, and leaves no gap in the numbers", async () => {
    const seq = await sequence("one", "two", "three");
    const done = await enroll(seq.id, 3, "completed");
    await enroll((await sequence("elsewhere")).id, 0);
    expect((await request(app).delete(`/api/sequences/${seq.id}/steps/${seq.steps[1].id}`)).status).toBe(204);
    expect((await storage.getSequenceSteps(h.org.id, seq.id)).map((x) => [x.stepNumber, x.content])).toEqual([[1, "one"], [2, "three"]]);
    expect((await row(done)).currentStep).toBe(3);
  });

  it("someone enrolled while the delete is under way still stops it", async () => {
    const seq = await sequence("one", "two");
    let deleting: Promise<request.Response>;
    let settled = false;
    await db.transaction(async (tx) => {
      await tx.select().from(s.campaignSequences).where(eq(s.campaignSequences.id, seq.id)).for("update");
      deleting = request(app).delete(`/api/sequences/${seq.id}/steps/${seq.steps[0].id}`).then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled, "waits its turn").toBe(false);
      await enroll(seq.id, 1, "active", tx);
    });
    expect((await deleting!).status).toBe(409);
    expect(await storage.getSequenceSteps(h.org.id, seq.id)).toHaveLength(2);
  });

  it("the reorder call keeps places, and keeps a step it does not name", async () => {
    const other = await sequence("a", "b", "c");
    const past = await enroll(other.id, 1);
    const [a, b, c] = other.steps.map((x) => x.id!);
    const res = await request(app).put(`/api/sequences/${other.id}/steps/reorder`).send({ stepIds: [a, c, b] });
    expect((res.body as Step[]).map((x) => x.id)).toEqual([a, c, b]);
    await run(past);
    expect(sent).toEqual(["c"]);
    const partial = await request(app).put(`/api/sequences/${other.id}/steps/reorder`).send({ stepIds: [b] });
    expect((partial.body as Step[]).map((x) => x.id)).toEqual([b, a, c]);
  });

  it("a save landing after the due list was read, or while the message goes out, leaves the right place", async () => {
    const seq = await sequence("one", "two", "three");
    const e = await enroll(seq.id, 1);
    const due = await dueRow(e);
    const kept = seq.steps.map(({ id, content }) => ({ id, ...words(content) }));
    expect((await save(seq.id, [words("intro"), ...kept])).status).toBe(200);
    duringSend = () => save(seq.id, [words("again"), words("intro"), ...kept]);
    await run(e, due);
    expect(sent).toEqual(["two"]);
    const now = await storage.getSequenceSteps(h.org.id, seq.id);
    expect(now.find((x) => x.stepNumber === 4)!.content).toBe("two");
    expect((await row(e)).currentStep).toBe(4);
  });

  it("taking out the very step that is going out still leaves the ones after it to come", async () => {
    const seq = await sequence("one", "two", "three", "four");
    const e = await enroll(seq.id, 1);
    duringSend = () => save(seq.id, seq.steps.filter((x) => x.content !== "two").map(({ id, content }) => ({ id, ...words(content) })));
    await run(e);
    expect(await row(e)).toMatchObject({ status: "active", currentStep: 1 });
    duringSend = null;
    await db.update(s.sequenceEnrollments).set({ nextStepScheduledAt: new Date(Date.now() - 60_000) }).where(eq(s.sequenceEnrollments.id, e));
    await run(e);
    expect(sent).toEqual(["two", "three"]);
  });

  it("an enrollment stopped after the due list was read is not sent to", async () => {
    const seq = await sequence("one", "two");
    const e = await enroll(seq.id, 0);
    const due = await dueRow(e);
    await storage.pauseEnrollment(h.org.id, e, "Lead responded");
    await run(e, due);
    expect(sent).toEqual([]);
    expect(await row(e)).toMatchObject({ status: "paused", currentStep: 0 });
  });

  it("a refused save changes nothing, and another account's sequence or step cannot be written", async () => {
    const mine = await sequence("one", "two");
    const e = await enroll(mine.id, 1);
    for (const steps of [[], [words("ok"), { ...words("bad"), content: null }], "x"]) {
      expect((await save(mine.id, steps, { name: "Changed" })).status, JSON.stringify(steps)).toBe(400);
    }
    expect((await storage.getSequence(h.org.id, mine.id))!.name).toBe("Follow up");
    expect((await storage.getSequenceSteps(h.org.id, mine.id)).map((x) => x.content)).toEqual(["one", "two"]);

    h.org = { id: orgIds[1] };
    expect((await save(mine.id, [words("theirs")])).status).toBe(404);
    const { readEnrollmentPlace, saveSequenceWithSteps } = await import("../../server/storage/sequenceEdits");
    expect(await saveSequenceWithSteps(h.org.id, mine.id, { name: "Theirs" }, [words("theirs")])).toBeUndefined();
    expect(await readEnrollmentPlace(h.org.id, e)).toBeUndefined();
    // Removed between the route's look and its write: still "not found".
    vi.spyOn(storage, "getSequence").mockResolvedValueOnce({ id: mine.id } as never);
    expect((await save(mine.id, [words("theirs")])).status).toBe(404);
    const theirs = await sequence("theirs");
    // Naming the other account's step makes a new step here and leaves that one alone.
    expect((await save(theirs.id, [{ id: mine.steps[0].id, ...words("taken") }])).status).toBe(200);
    expect((await storage.getSequenceSteps(h.org.id, theirs.id)).map((x) => x.content), "its words are kept").toEqual(["taken"]);
    h.org = { id: orgIds[0] };
    expect((await storage.getSequenceSteps(h.org.id, mine.id)).map((x) => x.content)).toEqual(["one", "two"]);
    expect((await row(e)).currentStep).toBe(1);
  });
});
