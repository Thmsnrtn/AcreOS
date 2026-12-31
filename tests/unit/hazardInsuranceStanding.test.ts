/**
 * Where a bought note's insurance stands is decided in one place,
 * shared/notes/hazardInsurance.ts, from the expiry date and the organization's
 * own day. Nothing else may read the stored status as if it were the answer.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { insuranceStanding, type InsuranceFacts } from "../../shared/notes/hazardInsurance";
import { daysUntilDay } from "../../shared/dates/calendar";
import { escrowInPaymentsCents } from "../../shared/notes/paymentEscrow";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const TODAY = "2026-12-02";
const facts = (over: Partial<InsuranceFacts> = {}): InsuranceFacts => ({
  insuranceStatus: "verified", insuranceCarrier: "Acme Mutual", insurancePolicyNumber: "P-1", insuranceExpiresAt: null, ...over,
});
const NOTHING = { insuranceCarrier: null, insurancePolicyNumber: null };

describe("where a note's insurance stands", () => {
  it.each([
    ["verified, ended yesterday", facts({ insuranceExpiresAt: "2026-12-01" }), "lapsed", "Lapsed 1 day ago"],
    ["expiring soon, ended a month ago", facts({ insuranceStatus: "expiring_soon", insuranceExpiresAt: "2026-11-02" }), "lapsed", "Lapsed 30 days ago"],
    ["only a date, and it has passed", facts({ ...NOTHING, insuranceExpiresAt: "2026-12-01" }), "lapsed", "Lapsed 1 day ago"],
    ["marked lapsed by hand, date still ahead", facts({ insuranceStatus: "lapsed", insuranceExpiresAt: "2027-12-01" }), "lapsed", "Lapsed"],
    ["ends today", facts({ insuranceExpiresAt: TODAY }), "expiring_soon", "Expires today"],
    ["ends in 60 days", facts({ insuranceExpiresAt: "2027-01-31" }), "expiring_soon", "Expires in 60 days"],
    ["ends in 61 days", facts({ insuranceExpiresAt: "2027-02-01" }), "verified", "Verified"],
    ["renewed for a year, status not touched", facts({ insuranceStatus: "expiring_soon", insuranceExpiresAt: "2027-12-01" }), "verified", "Verified"],
    ["marked expiring, no date", facts({ insuranceStatus: "expiring_soon" }), "expiring_soon", "Expiring soon"],
    ["force-placed, old policy's date", facts({ insuranceStatus: "force_placed", insuranceExpiresAt: "2026-12-01" }), "force_placed", "Force-placed, expiry date passed 1 day ago"],
    ["a carrier and no date", facts({ insurancePolicyNumber: null }), "verified", "Verified"],
    ["nothing on file", facts(NOTHING), "not_checked", "Not checked"],
    ["only spaces on file", facts({ insuranceCarrier: " ", insurancePolicyNumber: "" }), "not_checked", "Not checked"],
  ])("%s", (_name, f, state, summary) => {
    const s = insuranceStanding(f, TODAY);
    expect([s.state, s.summary]).toEqual([state, summary]);
    expect(s.needsAttention).toBe(state === "lapsed" || state === "expiring_soon" || state === "force_placed");
  });

  it("counts calendar days, and an impossible day is not a day", () => {
    expect(daysUntilDay("2026-12-02", TODAY)).toBe(0);
    expect(daysUntilDay("2027-03-15", "2027-03-13")).toBe(2);
    expect(daysUntilDay("2026-02-30", TODAY)).toBeNull();
    expect(daysUntilDay(null, TODAY)).toBeNull();
  });

  it("a bounced payment's escrow is taken back out", () => {
    expect(escrowInPaymentsCents([])).toBe(0);
    expect(escrowInPaymentsCents([{ escrowCents: 22_000 }, { escrowCents: 22_000 }, { escrowCents: -22_000 }])).toBe(22_000);
  });

  it("no other file reads the stored status", () => {
    const root = path.resolve(__dirname, "../..");
    const files = ["server", "client/src", "shared"].flatMap((dir) =>
      (fs.readdirSync(path.join(root, dir), { recursive: true }) as string[])
        .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
        .map((f) => path.join(dir, f)),
    );
    expect(files.length).toBeGreaterThan(1500);
    const readers = files.filter((f) => /\binsuranceStatus\b|\binsurance_status\b/.test(stripComments(fs.readFileSync(path.join(root, f), "utf8"))));
    expect(readers.sort()).toEqual([
      "client/src/components/note-compliance-card.tsx",
      "client/src/pages/note-detail.tsx",
      "server/routes-notes.ts",
      "shared/notes/hazardInsurance.ts",
      "shared/schema/notes-vertical.ts",
    ]);
  });
});
