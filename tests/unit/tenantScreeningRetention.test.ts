/**
 * Founder ruling 1 (2026-12-21): applicant-screening records are retained
 * two years from the screening DECISION, configurable per organization.
 * These pin the arithmetic the erasure refusal rests on.
 */
import { describe, it, expect } from "vitest";
import { tenantScreeningRetentionDays, screeningRetainedUntil } from "@shared/privacy/tenantScreeningRetention";

const DAY_MS = 86_400_000;
const attestedAt = new Date("2024-01-10T00:00:00Z");
const updatedAt = new Date("2024-03-01T00:00:00Z");

describe("tenant screening retention window", () => {
  it("defaults to two years", () => {
    expect(tenantScreeningRetentionDays(undefined)).toBe(730);
    expect(tenantScreeningRetentionDays(null)).toBe(730);
    expect(tenantScreeningRetentionDays({})).toBe(730);
    expect(tenantScreeningRetentionDays({ retentionPolicies: {} })).toBe(730);
  });

  it("honours an organization's configured number of days", () => {
    expect(tenantScreeningRetentionDays({ retentionPolicies: { tenantScreenings: { enabled: true, retentionDays: 1095 } } })).toBe(1095);
    expect(tenantScreeningRetentionDays({ retentionPolicies: { tenantScreenings: { enabled: true, retentionDays: 1 } } })).toBe(1);
  });

  it("falls back to the default for a value that is not a whole number of days in range", () => {
    for (const retentionDays of [0, -5, 1.5, "730", null, 36_501, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(tenantScreeningRetentionDays({ retentionPolicies: { tenantScreenings: { enabled: true, retentionDays } } })).toBe(730);
    }
  });

  it("enabled:false does not switch the hold off: the window is a record-keeping floor, not an opt-in", () => {
    expect(tenantScreeningRetentionDays({ retentionPolicies: { tenantScreenings: { enabled: false, retentionDays: 900 } } })).toBe(900);
    expect(tenantScreeningRetentionDays({ retentionPolicies: { tenantScreenings: { enabled: false } } })).toBe(730);
  });

  it("the window starts at the outcome's write when an outcome is recorded, else at the attestation", () => {
    expect(screeningRetainedUntil({ outcome: "denied", attestedAt, updatedAt }, 0).getTime()).toBe(updatedAt.getTime());
    expect(screeningRetainedUntil({ outcome: null, attestedAt, updatedAt }, 0).getTime()).toBe(attestedAt.getTime());
  });

  it("retained until = decision + days", () => {
    expect(screeningRetainedUntil({ outcome: "denied", attestedAt, updatedAt }, 730).getTime()).toBe(updatedAt.getTime() + 730 * DAY_MS);
    expect(screeningRetainedUntil({ outcome: null, attestedAt, updatedAt }, 10).getTime()).toBe(attestedAt.getTime() + 10 * DAY_MS);
  });
});
