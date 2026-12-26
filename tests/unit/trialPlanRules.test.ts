/**
 * The pure rules behind the full-Pro trial (founder ruling 16): which tier is
 * in effect, and what a limit refusal says during and after a trial.
 * Behaviour through the real routes is in trialIsFullPro.realdb.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));

import { effectiveTierFor, isOnTrial } from "../../server/services/effectiveTier";
import { buildFlagContext } from "../../server/services/featureFlags";
import { TIER_LIMITS } from "@shared/billing/tier-limits";
import { planLimitDetails, planLimitMessage } from "@shared/billing/plan-limit-copy";
import { planMayConnectProviders, planMayListByok, tierInEffect } from "../../client/src/lib/byok-plan";

const DAY = 86_400_000;
const open = new Date(Date.now() + 3 * DAY);
const past = new Date(Date.now() - 1000);

describe("the tier in effect", () => {
  it("is Pro for a free org while its window is open, and the stored tier otherwise", () => {
    expect(effectiveTierFor({ subscriptionTier: "free", trialEndsAt: open })).toBe("pro");
    expect(effectiveTierFor({ subscriptionTier: "free", trialEndsAt: open.toISOString() })).toBe("pro");
    expect(effectiveTierFor({ subscriptionTier: "free", trialEndsAt: past })).toBe("free");
    expect(effectiveTierFor({ subscriptionTier: "free", trialEndsAt: null })).toBe("free");
    // A plan someone bought is what they have, higher or lower than the trial.
    expect(effectiveTierFor({ subscriptionTier: "starter", trialEndsAt: open })).toBe("starter");
    expect(effectiveTierFor({ subscriptionTier: "solo", trialEndsAt: open })).toBe("starter");
    expect(effectiveTierFor({ subscriptionTier: "scale", trialEndsAt: open })).toBe("scale");
    expect(effectiveTierFor({ subscriptionTier: "enterprise", trialEndsAt: open })).toBe("enterprise");
    expect(effectiveTierFor(undefined)).toBe("free");
    expect(isOnTrial({ subscriptionTier: "pro", trialEndsAt: open })).toBe(false);
  });

  it("feature flags see it", () => {
    expect(buildFlagContext({ organization: { subscriptionTier: "free", trialEndsAt: open } }).tier).toBe("pro");
    expect(buildFlagContext({ organization: { subscriptionTier: "free", trialEndsAt: past } }).tier).toBe("free");
    expect(buildFlagContext({}).tier).toBeUndefined();
  });

  it("the client's own-key pages read it, and fall back to the plan for a cached organization", () => {
    expect(planMayConnectProviders(tierInEffect({ subscriptionTier: "free", effectiveTier: "pro" }))).toBe(true);
    expect(planMayListByok(tierInEffect({ subscriptionTier: "free", effectiveTier: "free" }))).toBe(false);
    expect(planMayListByok(tierInEffect({ subscriptionTier: "starter" }))).toBe(true);
    expect(planMayListByok(tierInEffect(undefined))).toBe(false);
  });
});

describe("what a limit refusal says", () => {
  const pro = TIER_LIMITS.pro.properties!;
  const free = TIER_LIMITS.free.properties!;

  it("during a trial it names the trial, not a plan the org never bought", () => {
    const d = planLimitDetails({ resourceType: "properties", tier: "pro", current: pro, limit: pro, onTrial: true });
    expect(d.title).toBe("Property limit reached on your Pro trial");
    expect(planLimitMessage(d)).toBe(`You've reached ${pro} properties on your Pro trial. Scale has no property limit.`);
  });

  it("after a trial it says the records stay, and points at a plan that would really take the next one", () => {
    const some = planLimitDetails({ resourceType: "properties", tier: "free", current: free + 1, limit: free });
    expect(some.nextTier).toBe("starter");
    expect(planLimitMessage(some)).toBe(
      `You have ${free + 1} properties and Free allows ${free}. They all stay; adding more needs a bigger plan. ` +
        `Starter allows ${TIER_LIMITS.starter.properties} properties.`,
    );
    // More than Starter holds: Starter would still refuse, so it is not offered.
    const many = planLimitDetails({ resourceType: "properties", tier: "free", current: TIER_LIMITS.starter.properties! + 10, limit: free });
    expect(many.nextTier).toBe("pro");
    expect(many.upgradeUrl).toBe("/settings#billing?tier=pro");
  });

  it("at the cap, off trial, it is the sentence it always was", () => {
    const d = planLimitDetails({ resourceType: "properties", tier: "free", current: free, limit: free });
    expect(planLimitMessage(d)).toBe(`You've reached ${free} properties on Free. Starter allows ${TIER_LIMITS.starter.properties} properties.`);
  });
});
