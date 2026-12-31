/**
 * The buy-and-hold walk's record-payment leg observes the PROVISIONED rent
 * receipt, not only the walk's own in-app fixture (follow-up named in
 * docs/company/next-moves/2026-12-18-self-test-walk-cures.md).
 *
 * BH-2 provisions tpl_landlord_rent_received_receipt, which emails the tenant
 * on every rent.received. The tenant is a counterparty, and counterparty mail
 * goes out only under the org's OWN connected identity (founder decision
 * 2026-07-17). The walk org connects none, so the receipt's email must be
 * refused — logged "unavailable", never sent — while its in-app notice still
 * posts and the run ends "completed_with_gaps".
 *
 * The leg is exercised here against a fake walk context so every way the run
 * could claim a send, or the check could pass over nothing, is shown to fail.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real workflow engine runs the real receipt template below, with its
// rails stood up as doubles (the same set workflowActionHonesty.test.ts uses),
// so the walk leg is checked against the run the engine actually produces.
const updateWorkflowRun = vi.fn(async (id: number, updates: any) => ({ id, ...updates }));
vi.mock("../../server/storage", () => ({
  storage: {
    createWorkflowRun: async (data: any) => ({ id: 2, ...data }),
    updateWorkflowRun: (...args: any[]) => updateWorkflowRun(...(args as [number, any])),
    createTask: async (t: any) => ({ id: 42, ...t }),
    createNotification: async (n: any) => ({ id: 7, ...n }),
    getTeamMembers: async () => [{ userId: "u-1", email: null, isActive: true }],
    // 2026-12-31: the engine reads the switch before every step.
    getWorkflow: async () => ({ id: 1, isActive: true }),
    getActiveWorkflowsByTrigger: async () => [],
  },
}));
// 2026-12-21: a workflow notification goes to each active team member by their
// own preferences (it used to be addressed to "system", which nobody reads), so
// these fixtures have one member who accepts it.
vi.mock("../../server/services/notificationPreferences", () => ({
  notificationPrefsService: { shouldNotify: async () => true },
}));
const sendEmail = vi.fn(async (_opts: any): Promise<any> => ({ success: true, messageId: "m", attempts: 1 }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: (...args: any[]) => sendEmail(...(args as [any])) },
}));
vi.mock("../../server/services/paxControls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/paxControls")>();
  return {
    ...actual,
    getPaxControls: async () => ({
      paused: false,
      pausedUntil: null,
      pausedBy: null,
      checkFailed: false,
      stance: "ask_before_sending",
      leadScoring: true,
      borrowerReminders: true,
      inboxDrafts: true,
      rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
      limits: { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null },
      members: {},
      mySites: [],
      timezone: "America/Chicago",
    }),
  };
});
vi.mock("../../server/services/paxReceipts", () => ({ recordPaxEffect: async () => ({ written: true }) }));

import { buyAndHoldWalk, RENT_RECEIPT_TEMPLATE_ID } from "../journey/specs/buy-and-hold";
import { LAND_INVESTING_WORKFLOW_TEMPLATES, workflowEngine } from "../../server/services/workflow-engine";
import { BUSINESS_TYPES } from "../../shared/business-types";
import { isGapStepStatus } from "../../shared/workflows/runGaps";

const step = buyAndHoldWalk.steps.find((s) => s.id === "record-payment")!;

const PAYMENT_ID = 701;
const FIXTURE_WF = 126;
const RECEIPT_WF = 123;

const PAYMENT = { id: PAYMENT_ID, isPartial: true, allocatedCents: 50_000, unappliedCents: 0, stripePaymentIntentId: null };
const TRIGGER = { event: "rent.received", data: { paymentId: PAYMENT_ID, rentAmount: 500, propertyAddress: "226 BH Walk Way", rentPeriodLabel: "this month" } };
const FIXTURE_RUN = { id: 1, status: "completed", triggerData: TRIGGER, executionLog: [{ actionId: "n", actionType: "send_notification", status: "completed" }] };

const MANIFEST = [
  { templateId: "tpl_landlord_lease_renewal_countdown", workflowId: 121, name: "Renewal", installedBy: "u" },
  { templateId: "tpl_landlord_maintenance_request_triage", workflowId: 122, name: "Maintenance", installedBy: "u" },
  { templateId: RENT_RECEIPT_TEMPLATE_ID, workflowId: RECEIPT_WF, name: "Receipt", installedBy: "u" },
  { templateId: "tpl_lease_expiring", workflowId: 124, name: "Expiring", installedBy: "u" },
];

const REASON =
  "No email was sent: connect your email to enable this. Workflow email goes out under your organization's own connected identity (Settings → Connections — your email account or verified sending domain); RangeMeridian never sends to your sellers and buyers from the platform address.";

function receiptRun(over: { email?: Record<string, unknown>; notice?: Record<string, unknown>; status?: string; trigger?: unknown; log?: any[] } = {}) {
  return {
    id: 2,
    status: over.status ?? "completed_with_gaps",
    triggerData: over.trigger ?? TRIGGER,
    executionLog: over.log ?? [
      { actionId: "action_rent_receipt_email", actionType: "send_email", status: "unavailable", result: { status: "unavailable", emailSent: false, emailTo: "a@example.test", reason: REASON }, ...over.email },
      { actionId: "action_rent_received_notify", actionType: "send_notification", status: "completed", ...over.notice },
    ],
  };
}

type Opts = { driver?: "staging" | "realdb"; manifest?: any[] | undefined; receiptRuns?: any[]; sent?: number | null };

function run(opts: Opts = {}) {
  const driver = opts.driver ?? "staging";
  const calls: string[] = [];
  const reply = (method: string, p: string): { status: number; body: any } => {
    calls.push(`${method} ${p}`);
    if (method === "POST" && p === "/api/leases/lease-b/payments") return { status: 201, body: { payment: PAYMENT } };
    if (method === "GET" && p === "/api/leases/lease-b/ledger") return { status: 200, body: { charges: [{ balanceCents: 70_000, paidCents: 50_000 }], payments: [PAYMENT] } };
    if (method === "GET" && p === "/api/rent-ledger/summary") return { status: 200, body: { paymentsCount: 1, totalCents: 50_000 } };
    if (method === "GET" && p === `/api/workflows/${FIXTURE_WF}/runs`) return { status: 200, body: [FIXTURE_RUN] };
    if (method === "GET" && p === `/api/workflows/${RECEIPT_WF}/runs`) return { status: 200, body: opts.receiptRuns ?? [receiptRun()] };
    if (method === "GET" && p === "/api/organization") {
      const m = "manifest" in opts ? opts.manifest : MANIFEST;
      return { status: 200, body: { id: 91, onboardingData: m === undefined ? { businessType: "buy_and_hold" } : { businessType: "buy_and_hold", provisionedWorkflowTemplates: m } } };
    }
    throw new Error(`unexpected ${method} ${p}`);
  };
  const stored: Record<string, unknown> = { leaseB: "lease-b", workflow: FIXTURE_WF };
  const ctx: any = {
    driver,
    orgId: 91,
    tag: "walk-bh-unit",
    api: vi.fn(async (method: string, p: string) => reply(method, p)),
    sql: vi.fn(async () => {
      throw new Error("no SQL here");
    }),
    check: (cond: unknown, msg: string) => {
      if (!cond) throw new Error(msg);
    },
    store: (k: string, v: unknown) => {
      stored[k] = v;
    },
    get: (k: string) => {
      if (!(k in stored)) throw new Error(`nothing stored under ${k}`);
      return stored[k];
    },
    sentCount: () => ("sent" in opts ? opts.sent! : driver === "staging" ? null : 0),
  };
  return { result: step.run(ctx), calls };
}

describe("the template the leg looks for is the one buy_and_hold provisions", () => {
  it("is in buy_and_hold's declared set, and it carries one email and one notice", () => {
    expect(BUSINESS_TYPES.buy_and_hold.workflowTemplateIds).toContain(RENT_RECEIPT_TEMPLATE_ID);
    const tpl = LAND_INVESTING_WORKFLOW_TEMPLATES.find((t) => t.id === RENT_RECEIPT_TEMPLATE_ID)!;
    expect(tpl.trigger.event).toBe("rent.received");
    expect(tpl.actions.map((a) => a.type).sort()).toEqual(["send_email", "send_notification"]);
  });

  it("an unavailable step is a gap, so the engine ends such a run completed_with_gaps", () => {
    expect(isGapStepStatus("unavailable")).toBe(true);
  });
});

describe("record-payment observes the provisioned receipt's BYO refusal", () => {
  it("staging, receipt refused for want of an identity: passes, and reads the receipt's own runs", async () => {
    const { result, calls } = run();
    const out = await result;
    expect(out.observed.receipt).toEqual({ provisioned: true, workflowId: RECEIPT_WF, runId: 2, runStatus: "completed_with_gaps", email: "unavailable", notice: "completed" });
    expect(calls).toContain(`GET /api/workflows/${RECEIPT_WF}/runs`);
  });

  it("rehearsal with no provisioned templates: passes and records that nothing was provisioned", async () => {
    const { result, calls } = run({ driver: "realdb", manifest: undefined });
    const out = await result;
    expect(out.observed.receipt).toEqual({ provisioned: false });
    expect(calls).not.toContain(`GET /api/workflows/${RECEIPT_WF}/runs`);
  });

  const failures: Array<[string, Opts]> = [
    ["the email went out (completed, emailSent true)", { receiptRuns: [receiptRun({ email: { status: "completed", result: { emailSent: true, emailTo: "a@example.test" } } })] }],
    ["the email is unavailable but claims emailSent true", { receiptRuns: [receiptRun({ email: { result: { status: "unavailable", emailSent: true, reason: REASON } } })] }],
    ["the email was blocked for another reason, not for want of an identity", { receiptRuns: [receiptRun({ email: { status: "blocked", result: { status: "blocked", emailSent: false, reason: "No email sent: opted out" } } })] }],
    ["the refusal carries no reason", { receiptRuns: [receiptRun({ email: { result: { status: "unavailable", emailSent: false, reason: "" } } })] }],
    ["the refusal gives another reason than a missing identity", { receiptRuns: [receiptRun({ email: { result: { status: "unavailable", emailSent: false, reason: "No email sent: this contact has opted out of contact." } } })] }],
    ["the email step failed outright", { receiptRuns: [receiptRun({ email: { status: "failed", result: undefined } })] }],
    ["the in-app notice did not post", { receiptRuns: [receiptRun({ notice: { status: "skipped" } })] }],
    ["the run reports completed though a step did not run", { receiptRuns: [receiptRun({ status: "completed" })] }],
    ["the receipt never ran", { receiptRuns: [] }],
    ["the receipt ran only for another payment", { receiptRuns: [receiptRun({ trigger: { ...TRIGGER, data: { ...TRIGGER.data, paymentId: 999 } } })] }],
    ["the receipt ran twice for this payment", { receiptRuns: [receiptRun(), { ...receiptRun(), id: 3 }] }],
    ["the receipt's email step is missing from the log", { receiptRuns: [receiptRun({ log: [{ actionId: "n", actionType: "send_notification", status: "completed" }] })] }],
    ["staging, and the manifest is empty", { manifest: [] }],
    ["staging, and the org has no manifest at all", { manifest: undefined }],
    ["staging, and the manifest names other templates but not the receipt", { manifest: MANIFEST.filter((e) => e.templateId !== RENT_RECEIPT_TEMPLATE_ID) }],
    ["rehearsal, and the manifest names other templates but not the receipt", { driver: "realdb", manifest: MANIFEST.filter((e) => e.templateId !== RENT_RECEIPT_TEMPLATE_ID) }],
    ["the rehearsal saw a send", { driver: "realdb", sent: 1 }],
  ];
  it.each(failures)("fails when %s", async (_label, opts) => {
    await expect(run(opts).result).rejects.toThrow();
  });
});

/** The rail answer an org with NO connected sending identity gets (emailService, configuration_error). */
const NO_CONNECTED_IDENTITY = {
  success: false,
  error: "No connected email identity for this organization. Connect your email account or verify your sending domain (Settings → Connections) to email sellers and buyers — platform email is reserved for system notices.",
  errorType: "configuration_error",
  attempts: 0,
  retryable: false,
};

/** Run the REAL receipt template through the REAL engine and return the run as the runs route would serve it. */
async function engineReceiptRun(): Promise<any> {
  const tpl = LAND_INVESTING_WORKFLOW_TEMPLATES.find((t) => t.id === RENT_RECEIPT_TEMPLATE_ID)!;
  updateWorkflowRun.mockClear();
  await workflowEngine.executeWorkflow(
    { id: RECEIPT_WF, organizationId: 91, name: "Receipt", description: "", trigger: tpl.trigger, actions: tpl.actions, isActive: true } as any,
    { event: "rent.received" as any, entityId: PAYMENT_ID, entityType: "rent_payment", data: { ...TRIGGER.data, tenantEmail: "a@example.test", tenantName: "A", ytdPaid: 500, nextDueDate: "2026-12-28", orgName: "Walk" } },
  );
  const merged = Object.assign({}, ...updateWorkflowRun.mock.calls.map((c) => c[1]));
  return { id: 2, triggerData: TRIGGER, ...merged };
}

describe("the leg agrees with the run the real engine produces for the real template", () => {
  beforeEach(() => sendEmail.mockClear());

  it("no connected identity: the engine's own run passes the leg, and the send was tried once, on the counterparty lane", async () => {
    sendEmail.mockResolvedValue(NO_CONNECTED_IDENTITY);
    const produced = await engineReceiptRun();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].purpose).toBe("counterparty");
    const out = await run({ receiptRuns: [produced] }).result;
    expect(out.observed.receipt).toMatchObject({ provisioned: true, runStatus: "completed_with_gaps", email: "unavailable", notice: "completed" });
  });

  it("a connected identity that really sends: the engine's run FAILS the leg (the walk org must not be able to send)", async () => {
    sendEmail.mockResolvedValue({ success: true, messageId: "m", attempts: 1 });
    const produced = await engineReceiptRun();
    await expect(run({ receiptRuns: [produced] }).result).rejects.toThrow(/unavailable and unsent/);
  });

  it("the rail refuses the recipient on compliance grounds: the engine's run FAILS the leg (a different refusal than the one the walk pins)", async () => {
    sendEmail.mockResolvedValue({ success: false, error: "suppressed", errorType: "recipient_rejected", attempts: 1, retryable: false });
    const produced = await engineReceiptRun();
    await expect(run({ receiptRuns: [produced] }).result).rejects.toThrow();
  });
});
