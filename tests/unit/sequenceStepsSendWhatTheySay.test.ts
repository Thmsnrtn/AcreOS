/**
 * What the drip processor does once leads can actually be enrolled
 * (2026-12-21). No lead could be enrolled before, so none of these had ever
 * run for a customer:
 *   - {{propertyAddress}} was filled with the owner's mailing address;
 *   - an "if responded" step answered "do not send" on both branches;
 *   - a run that found nothing past a crashed run's cursor returned without
 *     resetting it, so every lower-id enrollment stopped;
 *   - a refused send was counted as a used step, so the enrollment ran to
 *     "completed" with nothing sent and nobody told.
 *
 * The REAL processor, with storage, the gates and the email transport stubbed.
 * Nothing is sent.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const H = vi.hoisted(() => ({
  steps: [] as Row[],
  due: [] as Row[],
  activities: [] as Row[],
  enrollments: [] as Row[],
  places: new Map<number, number>(),
  cursor: 0,
  nowMs: null as number | null,
  sendMs: 0,
  updates: [] as Array<{ id: number; patch: Row }>,
  paused: [] as Array<{ id: number; reason: string }>,
  completed: [] as number[],
  mail: [] as Array<{ to: string; subject: string; html: string }>,
  sendResult: { success: true } as Row,
}));

vi.mock("../../server/utils/clock", () => ({
  clock: { now: () => new Date(H.nowMs ?? Date.now()), nowMs: () => H.nowMs ?? Date.now() },
}));
vi.mock("../../server/storage", () => ({
  storage: {
    getSequenceSteps: async () => H.steps,
    getEnrollmentsDueForProcessing: async () => H.due,
    getLeadActivities: async () => H.activities,
    getLeadEnrollments: async () => H.enrollments,
    getJobCursor: async () => ({ lastProcessedId: H.cursor }),
    updateJobCursor: async (_j: string, id: number) => void (H.cursor = id),
    setJobStatus: async () => undefined,
    updateSequenceEnrollment: async (_o: number, id: number, patch: Row) => void H.updates.push({ id, patch }),
    pauseEnrollment: async (_o: number, id: number, reason: string) => void H.paused.push({ id, reason }),
    completeEnrollment: async (_o: number, id: number) => void H.completed.push(id),
  },
  db: { insert: () => ({ values: async () => undefined }) },
}));
// Since 2026-12-28 the processor reads where the enrollment stands together with
// the steps, at the start and after the send (sequenceEditKeepsPlaces.realdb.test.ts).
vi.mock("../../server/storage/sequenceEdits", () => ({
  readEnrollmentPlace: async (_o: number, id: number) => ({ status: "active", currentStep: H.places.get(id) ?? 0, steps: H.steps }),
}));
vi.mock("../../server/services/paxControls", async (orig) => ({
  ...(await orig<typeof import("../../server/services/paxControls")>()),
  getPaxControls: async () => ({ paused: false, checkFailed: false, stance: "ask_before_sending" }),
}));
vi.mock("../../server/services/paxReceipts", () => ({ recordPaxEffect: async () => ({ written: true }) }));
vi.mock("../../server/services/leadReplyTo", () => ({ leadReplyToAddress: async () => undefined }));
vi.mock("../../server/services/compliance/contactFrequency", () => ({
  frequencyGateForLead: async () => ({ allowed: true }),
  describeFrequencySkip: () => "",
  recordContactTouch: async () => undefined,
}));
vi.mock("../../server/services/emailService", () => ({
  emailService: {
    isConfigured: async () => true,
    sendEmail: async (o: { to: string; subject: string; html: string }) => {
      if (H.nowMs !== null) H.nowMs += H.sendMs;
      if (H.sendResult.success) H.mail.push(o);
      return H.sendResult;
    },
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { sequenceProcessorService as processor } from "../../server/services/sequenceProcessor";

const DAY = 86_400_000;
const step = (stepNumber: number, extra: Row = {}): Row => ({
  id: stepNumber, sequenceId: 3, stepNumber, channel: "email", delayDays: 2,
  subject: `Step ${stepNumber}`, content: "Hello", conditionType: "always", conditionDays: null, ...extra,
});
const enrollment = (id = 1, extra: Row = {}, lead: Row = {}) => (
  H.places.set(id, (extra.currentStep as number) ?? 0),
  {
    id, sequenceId: 3, leadId: 42, currentStep: 0, status: "active", enrolledAt: new Date(Date.now() - 10 * DAY),
    sequence: { id: 3, organizationId: 7, name: "drip" },
    lead: {
      id: 42, organizationId: 7, firstName: "Dana", lastName: "Reed", email: "dana@example.test",
      address: "44 Oak St", propertyAddress: "Lot 7 CR 210", tcpaConsent: false, doNotContact: false, optOutDate: null, ...lead,
    },
    ...extra,
  }) as unknown as Parameters<typeof processor.processEnrollment>[0];
const reply = (daysAgo: number): Row => ({ type: "email_received", createdAt: new Date(Date.now() - daysAgo * DAY) });

beforeEach(() => {
  Object.assign(H, {
    steps: [step(1), step(2)], due: [], activities: [], enrollments: [], cursor: 0, nowMs: null, sendMs: 0,
    updates: [], paused: [], completed: [], mail: [], places: new Map(), sendResult: { success: true },
  });
});

describe("{{propertyAddress}} is the property's address", () => {
  it("fills the property, never where the owner gets mail", async () => {
    H.steps = [step(1, { subject: "About {{propertyAddress}}", content: "I would like to buy {{propertyAddress}}." }), step(2)];
    await processor.processEnrollment(enrollment());
    expect(H.mail).toHaveLength(1);
    expect(H.mail[0].subject).toBe("About Lot 7 CR 210");
    // 2026-12-31: typed words are sent as paragraphs, so their line breaks survive.
    expect(H.mail[0].html).toBe("<p>I would like to buy Lot 7 CR 210.</p>");
  });

  it("a lead with no property address is paused with the reason, and nothing is sent", async () => {
    H.steps = [step(1, { content: "Your land at {{propertyAddress}}" }), step(2)];
    await processor.processEnrollment(enrollment(1, {}, { propertyAddress: "  " }));
    expect(H.mail).toEqual([]);
    expect(H.updates).toEqual([]);
    expect(H.paused[0].reason).toMatch(/Step 1 uses \{\{propertyAddress\}\} and this lead has no property address/);
  });

  it("a placeholder sequences do not fill is never sent as braces", async () => {
    H.steps = [step(1, { content: "We offer {{offerAmount}}" })];
    await processor.processEnrollment(enrollment());
    expect(H.mail).toEqual([]);
    expect(H.paused[0].reason).toContain("{{offerAmount}}");
  });
});

describe("an 'if responded' step", () => {
  beforeEach(() => {
    H.steps = [step(1), step(2, { conditionType: "no_response", conditionDays: 3 }), step(3, { conditionType: "responded" }), step(4)];
  });

  it("sends to a lead who replied since they were enrolled, however long ago", async () => {
    H.activities = [reply(6)];
    await processor.processEnrollment(enrollment(1, { currentStep: 2 }));
    expect(H.mail.map((m) => m.subject)).toEqual(["Step 3"]);
  });

  it("is passed over for a lead who has not replied, or who replied before being enrolled", async () => {
    H.activities = [reply(30)];
    await processor.processEnrollment(enrollment(1, { currentStep: 2 }));
    expect(H.mail).toEqual([]);
    expect(H.updates[0].patch.currentStep).toBe(3);
    expect(H.updates[0].patch, "nothing was sent").not.toHaveProperty("lastStepSentAt");
    expect(H.paused).toEqual([]);
  });

  it("then stops: an ordinary step after it does not go to someone who replied", async () => {
    H.activities = [reply(1)];
    await processor.processEnrollment(enrollment(1, { currentStep: 2 }));
    expect(H.updates[0].patch.currentStep).toBe(3);
    expect(H.paused).toEqual([{ id: 1, reason: "Lead responded" }]);
  });

  it("a reply moves the lead to it, past the 'if no response' step", async () => {
    H.enrollments = [{ id: 1, sequenceId: 3, status: "active", currentStep: 1 }];
    await processor.pauseEnrollmentOnResponse(7, 42);
    expect(H.paused).toEqual([]);
    expect(H.updates[0].patch.currentStep).toBe(2);
  });

  it("a reply still pauses when an ordinary step comes first", async () => {
    H.enrollments = [{ id: 1, sequenceId: 3, status: "active", currentStep: 0 }];
    await processor.pauseEnrollmentOnResponse(7, 42);
    expect(H.paused).toEqual([{ id: 1, reason: "Lead responded" }]);
    expect(H.updates).toEqual([]);
  });
});

describe("a refused send is not a used step", () => {
  it("pauses with the reason and keeps the step, so Resume retries it", async () => {
    H.sendResult = { success: false, error: "No connected email identity for this organization.", errorType: "configuration_error" };
    await processor.processEnrollment(enrollment());
    expect(H.paused).toEqual([{ id: 1, reason: "Step 1 did not send: No connected email identity for this organization." }]);
    expect(H.updates).toEqual([]);
    expect(H.completed).toEqual([]);
  });

  it("a daily sending limit waits by itself", async () => {
    H.sendResult = { success: false, error: "Daily send limit reached", errorType: "quota_exceeded" };
    await processor.processEnrollment(enrollment());
    expect(H.paused).toEqual([]);
    expect(Object.keys(H.updates[0].patch)).toEqual(["nextStepScheduledAt"]);
  });
});

describe("the crash cursor", () => {
  it("is reset when every due enrollment sits below it, so the next run sends them", async () => {
    H.cursor = 50;
    H.due = [enrollment(12) as unknown as Row];
    await processor.processEnrollments();
    expect(H.mail).toEqual([]);
    expect(H.cursor).toBe(0);
    await processor.processEnrollments();
    expect(H.mail).toHaveLength(1);
  });

  it("a long run stops starting sends before its lock runs out; the rest stay due", async () => {
    H.nowMs = Date.now();
    H.sendMs = 15_000;
    H.due = [1, 2, 3, 4, 5, 6].map((id) => enrollment(id) as unknown as Row);
    await processor.processEnrollments();
    expect(H.mail).toHaveLength(3);
    expect(H.cursor).toBe(0);
  });
});
