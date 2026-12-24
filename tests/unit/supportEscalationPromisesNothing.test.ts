/**
 * When Pax passes a Help case on, it says what is true.
 *
 * It used to promise "A human will be on this shortly — typically within
 * minutes during business hours, and within a few hours otherwise". There is
 * no support staff. The case is flagged to the Eighty Chains team and stays open;
 * nothing sets a response time, so none may be stated.
 */
import { describe, expect, it, vi } from "vitest";

const messages: Array<{ role: string; content: string }> = [];
vi.mock("../../server/storage", () => ({
  storage: {
    updateSupportCase: vi.fn(async () => undefined),
    createSupportMessage: vi.fn(async (m: { role: string; content: string }) => { messages.push(m); return m; }),
  },
  db: {},
}));
const notify = vi.fn(async () => undefined);
vi.mock("../../server/services/supportNotifications", () => ({ notifyFounderOfTicket: notify }));

import { supportBrainService } from "../../server/services/supportBrain";

const service = supportBrainService as unknown as {
  escalateCase(c: Record<string, unknown>, reason: string): Promise<{ response: string; escalated: boolean }>;
};

describe("the escalation message on a Help case", () => {
  it("names no response time and no waiting person, and the hand-off it states really happens", async () => {
    const r = await service.escalateCase({ id: 5, organizationId: 7, subject: "Import stuck", priority: 1 }, "low confidence");
    expect(r.escalated).toBe(true);
    expect(messages.find((m) => m.role === "ai_support")?.content).toBe(r.response);
    expect(r.response).not.toMatch(/\b(?:minutes?|hours?|days?|shortly|soon|business|immediately|right away)\b/i);
    expect(r.response).not.toMatch(/\bhuman\b|\bspecialist\b|\bagent\b/i);
    expect(r.response).toMatch(/passed your case to the Eighty Chains team/);
    expect(r.response).toMatch(/can't tell you when/);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ orgId: 7, ticketId: 5, reason: "escalated" }));
  });
});
