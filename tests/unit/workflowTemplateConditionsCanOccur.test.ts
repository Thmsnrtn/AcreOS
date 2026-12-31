/**
 * A shipped automation must wait for something that can happen (2026-12-22).
 *
 * Three deal templates waited for `closed_won`, `due_diligence` and
 * `owner_finance`. None is a deal stage or a deal type, so the automations
 * showed "Active" with 0 runs, one of them installed for every note investor.
 * A fourth, the rehab kickoff, had no condition and announced a rehab on every
 * stage change.
 *
 * The check drives the REAL emitters over every legal transition and hands
 * each captured event to the REAL matcher. A template is good when some event
 * the product can emit runs it. A template added to a live trigger with an
 * impossible field or value fails here with no list to edit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { leads } from "@shared/schema";
import { isLiveWorkflowTriggerEvent } from "@shared/workflow-live-triggers";
import {
  DEAL_STATUSES,
  DEAL_STATUS_TRANSITIONS,
  LEAD_STATUSES,
  LEAD_STATUS_TRANSITIONS,
} from "@shared/lifecycle/pipeline-status";

const h = vi.hoisted(() => ({
  getActiveWorkflowsByTrigger: vi.fn(),
  createTask: vi.fn(async (t: Record<string, unknown>) => ({ id: 1, ...t })),
}));

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({
  storage: {
    getActiveWorkflowsByTrigger: h.getActiveWorkflowsByTrigger,
    // 2026-12-31: the engine reads the switch before every step.
    getWorkflow: vi.fn(async () => ({ id: 1, isActive: true })),
    createTask: h.createTask,
    createNotification: vi.fn(async () => ({ id: 1 })),
    createWorkflowRun: vi.fn(async (r: object) => ({ id: 1, ...r })),
    updateWorkflowRun: vi.fn(async (id: number, r: object) => ({ id, ...r })),
  },
}));
vi.mock("../../server/services/paxControls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/paxControls")>()),
  getPaxControls: async () => ({ paused: false, pausedUntil: null, checkFailed: false, stance: "ask_before_sending" }),
}));
vi.mock("../../server/services/paxReceipts", () => ({ recordPaxEffect: async () => ({ written: true }) }));

import {
  LAND_INVESTING_WORKFLOW_TEMPLATES,
  workflowEngine,
  type WorkflowEventData,
  type WorkflowTemplate,
} from "../../server/services/workflow-engine";
import { emitDealStageChanged } from "../../server/services/dealEvents";
import { emitLeadUpdated } from "../../server/services/leadEvents";
import { emitRentPaymentReceived } from "../../server/services/rentalEvents";
import { emitBorrowerPaymentReceived } from "../../server/services/borrower/portalPaymentPosting";

type Condition = NonNullable<WorkflowTemplate["trigger"]["conditions"]>[number];
type Emitted = WorkflowEventData;

const DEAL_TYPES = ["acquisition", "disposition"] as const; // deals.type
const ANALYSES = [null, { interestRate: 0 }, { interestRate: 9 }] as const;

/** Everything the product can emit for a trigger, through its real emitter. */
const DRIVERS: Record<string, () => void> = {
  "deal.stage_changed": () => {
    let id = 0;
    for (const from of DEAL_STATUSES)
      for (const to of DEAL_STATUS_TRANSITIONS[from])
        for (const type of DEAL_TYPES)
          for (const analysisResults of ANALYSES) {
            const row = { id: ++id, type, propertyId: 5, acceptedAmount: "20000", analysisResults };
            emitDealStageChanged(7, { ...row, status: from }, { ...row, status: to });
          }
  },
  "lead.status_changed": () => {
    const columns = Object.fromEntries(Object.keys(getTableColumns(leads)).map((c) => [c, null]));
    let id = 0;
    for (const from of LEAD_STATUSES)
      for (const to of LEAD_STATUS_TRANSITIONS[from]) {
        const row = { ...columns, id: ++id, firstName: "Ana", lastName: "Ruiz" };
        emitLeadUpdated(7, { ...row, status: from }, { ...row, status: to }, ["status"]);
      }
  },
  // Two books, one event: a loan payment and a month's rent.
  "payment.received": () => {
    const at = new Date("2026-12-01T12:00:00Z");
    for (const source of ["operator_recorded", "ach_autopay"])
      emitBorrowerPaymentReceived({
        organizationId: 7, noteId: 3, paymentId: 9, source, amountCents: 50_000, principalCents: 40_000, interestCents: 10_000,
        lateFeeCents: 0, scheduledPaymentCents: 50_000, paymentMethod: "check", paymentDate: at, dueDate: at, remainingBalanceCents: 900_000,
      } as Parameters<typeof emitBorrowerPaymentReceived>[0]);
    emitRentPaymentReceived({
      organizationId: 7, leaseId: "lease", paymentId: "pay", rentChargeId: null, amountCents: 120_000, isPartial: false, payorType: "tenant",
      method: "check", receivedAt: "2026-12-01", dueDate: "2026-12-01", chargeAmountCents: 120_000, chargeBalanceAfterCents: 0, legalPosture: null,
    });
  },
};

function emittedFor(event: string): Emitted[] {
  const captured: Emitted[] = [];
  const spy = vi.spyOn(workflowEngine, "emit").mockImplementation(async (e) => void captured.push(e));
  try {
    DRIVERS[event]?.();
  } finally {
    spy.mockRestore();
  }
  return captured.filter((e) => e.event === event);
}

/** The events that run a workflow, decided by the real engine. */
async function eventsThatRun(workflow: { name: string; trigger: unknown }, events: Emitted[]): Promise<Emitted[]> {
  const spy = vi.spyOn(workflowEngine, "executeWorkflow").mockResolvedValue({} as never);
  h.getActiveWorkflowsByTrigger.mockResolvedValue([{ id: 1, organizationId: 7, isActive: true, actions: [], ...workflow }]);
  const ran: Emitted[] = [];
  try {
    for (const e of events) {
      spy.mockClear();
      await workflowEngine.triggerWorkflows(e);
      if (spy.mock.calls.length > 0) ran.push(e);
    }
  } finally {
    spy.mockRestore();
  }
  return ran;
}

/** Why no event can satisfy a template, or [] when one can. */
async function whyItCanNeverRun(t: Pick<WorkflowTemplate, "name" | "trigger">): Promise<string[]> {
  const conditions = t.trigger.conditions ?? [];
  if (conditions.length === 0 || !isLiveWorkflowTriggerEvent(t.trigger.event)) return [];
  const events = emittedFor(t.trigger.event);
  if (events.length === 0) return [`no driver for ${t.trigger.event}: add one to DRIVERS`];
  const problems: string[] = [];
  for (const c of conditions) {
    if (!events.every((e) => c.field in e.data)) {
      problems.push(`${c.field} is not on ${t.trigger.event}`);
      continue;
    }
    const wanted = c.operator === "equals" ? [c.value] : Array.isArray(c.value) ? c.value : [];
    for (const v of wanted)
      if (!events.some((e) => e.data[c.field] === v)) problems.push(`${c.field} is never ${JSON.stringify(v)}`);
  }
  if ((await eventsThatRun(t, events)).length === 0) problems.push("no event satisfies all conditions");
  return problems;
}

const byId = (id: string) => LAND_INVESTING_WORKFLOW_TEMPLATES.find((t) => t.id === id)!;
const label = (e: Emitted) =>
  `${e.data.newStage}/${e.data.dealType}${e.data.sellerFinanced ? "/financed" : ""}`;
const labels = (events: Emitted[]) => [...new Set(events.map(label))].sort();

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("every shipped template waits for something that can happen", () => {
  const conditioned = LAND_INVESTING_WORKFLOW_TEMPLATES.filter(
    (t) => t.trigger.conditions?.length && isLiveWorkflowTriggerEvent(t.trigger.event),
  );

  it("reads a real population of templates and events", () => {
    expect(conditioned.length).toBeGreaterThanOrEqual(6);
    expect(emittedFor("deal.stage_changed").length).toBeGreaterThanOrEqual(60);
    expect(emittedFor("lead.status_changed").length).toBeGreaterThanOrEqual(30);
  });

  it.each(conditioned.map((t) => [t.id, t] as const))("%s can run", async (_id, t) => {
    expect(await whyItCanNeverRun(t)).toEqual([]);
  });

  it("the check catches an impossible value, field, combination and undriven trigger", async () => {
    const probe = (event: string, ...conditions: Condition[]) =>
      whyItCanNeverRun({ name: "probe", trigger: { event, conditions } as WorkflowTemplate["trigger"] });
    const eq = (field: string, value: unknown): Condition => ({ field, operator: "equals", value });

    expect(await probe("deal.stage_changed", eq("newStage", "closed_won"))).toContain('newStage is never "closed_won"');
    expect(await probe("deal.stage_changed", eq("dealType", "owner_finance"))).toContain('dealType is never "owner_finance"');
    expect(await probe("deal.stage_changed", eq("ownerFinanced", true))).toContain("ownerFinanced is not on deal.stage_changed");
    expect(await probe("deal.stage_changed", { field: "stage", operator: "in", value: ["closed", "won"] })).toContain('stage is never "won"');
    expect(await probe("deal.stage_changed", eq("stage", "closed"), eq("newStage", "accepted"))).toEqual(["no event satisfies all conditions"]);
    expect(await probe("rent.received", eq("lateFeeApplied", true))).toEqual(["no driver for rent.received: add one to DRIVERS"]);
    expect(await probe("deal.stage_changed", eq("newStage", "closed"))).toEqual([]);
  });
});

describe("each deal template runs at the moment its description names", () => {
  // Exact, so a template added to this trigger must state when it runs.
  const EXPECTED: Record<string, string[]> = {
    tpl_deal_closed: ["closed/acquisition", "closed/acquisition/financed", "closed/disposition", "closed/disposition/financed"],
    tpl_deal_stage_advanced: ["accepted/acquisition", "accepted/acquisition/financed", "accepted/disposition", "accepted/disposition/financed"],
    tpl_acquisition_closed: ["closed/acquisition", "closed/acquisition/financed"],
    tpl_note_setup: ["closed/disposition/financed"],
    tpl_fix_flip_rehab_kickoff: ["closed/acquisition", "closed/acquisition/financed"],
  };

  it("covers every template on deal.stage_changed", async () => {
    const actual: Record<string, string[]> = {};
    for (const t of LAND_INVESTING_WORKFLOW_TEMPLATES.filter((x) => x.trigger.event === "deal.stage_changed"))
      actual[t.id] = labels(await eventsThatRun(t, emittedFor("deal.stage_changed")));
    expect(actual).toEqual(EXPECTED);
  });

  it("closing an owner-financed sale creates the three note tasks", async () => {
    const t = byId("tpl_note_setup");
    h.getActiveWorkflowsByTrigger.mockResolvedValue([{ organizationId: 7, isActive: true, ...t }]);
    const event = emittedFor("deal.stage_changed").find((e) => label(e) === "closed/disposition/financed")!;
    await workflowEngine.triggerWorkflows(event);
    const titles = h.createTask.mock.calls.map((c) => String(c[0].title));
    expect(titles).toHaveLength(3);
    expect(titles[0]).toMatch(/promissory note/i);
    expect(titles[1]).toMatch(/payment schedule/i);
    expect(titles[2]).toMatch(/record the mortgage/i);
  });
});

describe("rows installed with the old conditions run on the corrected ones", () => {
  const OLD: Record<string, Condition[] | undefined> = {
    tpl_deal_stage_advanced: [{ field: "newStage", operator: "equals", value: "due_diligence" }],
    tpl_acquisition_closed: [{ field: "newStage", operator: "equals", value: "closed_won" }],
    tpl_note_setup: [
      { field: "newStage", operator: "equals", value: "closed_won" },
      { field: "dealType", operator: "equals", value: "owner_finance" },
    ],
    tpl_fix_flip_rehab_kickoff: undefined,
  };

  it.each(Object.keys(OLD))("%s", async (id) => {
    const t = byId(id);
    const events = emittedFor("deal.stage_changed");
    const installed = { name: t.name, trigger: { event: t.trigger.event, conditions: OLD[id] } };
    const ran = labels(await eventsThatRun(installed, events));
    expect(ran.length).toBeGreaterThan(0);
    expect(ran).toEqual(labels(await eventsThatRun(t, events)));
  });

  it("leaves a customer's own or edited workflow exactly as written", async () => {
    const events = emittedFor("deal.stage_changed");
    const run = (name: string, conditions: Condition[]) =>
      eventsThatRun({ name, trigger: { event: "deal.stage_changed", conditions } }, events);
    expect(await run("My rule", OLD.tpl_acquisition_closed!)).toEqual([]);
    expect(await run("My rule", [])).toHaveLength(events.length);
    // Same name, same number of conditions, a different value: an edit.
    const edited = await run(byId("tpl_acquisition_closed").name, [{ field: "newStage", operator: "equals", value: "cancelled" }]);
    expect(new Set(edited.map((e) => e.data.newStage))).toEqual(new Set(["cancelled"]));
  });
});

describe("a loan's receipt is for loan payments", () => {
  const t = byId("tpl_note_payment_received_receipt");
  const sources = (events: Emitted[]) => events.map((e) => e.data.source);

  it("rent fires the same event and does not run it, installed before or after 2026-12-28", async () => {
    const events = emittedFor("payment.received");
    expect(sources(events)).toEqual(["operator_recorded", "ach_autopay", "rent_ledger"]);
    const loans = ["operator_recorded", "ach_autopay"];
    expect(sources(await eventsThatRun(t, events))).toEqual(loans);
    expect(sources(await eventsThatRun({ name: t.name, trigger: { event: "payment.received" } }, events))).toEqual(loans);
    // The customer's own rule on "Payment received" still hears both.
    expect(await eventsThatRun({ name: "Mine", trigger: { event: "payment.received" } }, events)).toHaveLength(3);
  });
});

describe("a condition typed into the builder can match", () => {
  // The builder's value box only ever saves text.
  const run = async (operator: string, field: string, value: string) =>
    labels(
      await eventsThatRun(
        { name: "Typed", trigger: { event: "deal.stage_changed", conditions: [{ field, operator, value }] } },
        emittedFor("deal.stage_changed"),
      ),
    );

  it('"Is in" and "Is not in" read a comma-separated list', async () => {
    const isIn = await run("in", "newStage", "closed, accepted");
    expect(new Set(isIn.map((l) => l.split("/")[0]))).toEqual(new Set(["closed", "accepted"]));
    const notIn = await run("not_in", "newStage", "closed, accepted");
    expect(new Set(notIn.map((l) => l.split("/")[0]))).toEqual(
      new Set(["offer_sent", "countered", "in_escrow", "cancelled"]),
    );
    expect(await run("in", "newStage", "")).toEqual([]);
    expect(await run("not_in", "newStage", "")).toEqual([]);
  });

  it('"true" equals a real true on the event', async () => {
    const yes = await run("equals", "sellerFinanced", "true");
    const no = await run("not_equals", "sellerFinanced", "true");
    expect(yes.length).toBeGreaterThan(0);
    expect(yes.every((l) => l.endsWith("/financed"))).toBe(true);
    expect(no.length).toBeGreaterThan(0);
    expect(no.some((l) => l.endsWith("/financed"))).toBe(false);
  });
});

describe("lead.status_changed templates print only fields the event sends", () => {
  it("no placeholder is left as literal text", () => {
    const [event] = emittedFor("lead.status_changed");
    const templates = LAND_INVESTING_WORKFLOW_TEMPLATES.filter((t) => t.trigger.event === "lead.status_changed");
    expect(templates.map((t) => t.id)).toContain("tpl_lead_to_deal");
    for (const t of templates) {
      const used = [...JSON.stringify(t.actions).matchAll(/\{\{(\w+)/g)].map((m) => m[1]);
      expect(used.length).toBeGreaterThan(0);
      expect(used.filter((f) => !(f in event.data)), t.id).toEqual([]);
    }
  });
});
