// @vitest-environment jsdom
/**
 * The plan-limit banner is for customers. The founder account has no limits
 * (FOUNDER_TIER_LIMITS), so the founder build leaves the banner out, and with
 * it the price table it carried on every founder page. The customer build must
 * still show it: PageShell is shared, and the switch is one constant.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FOUNDER_TIER_LIMITS } from "../../shared/billing/tier-limits";

vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/components/page-topbar", () => ({ PageTopbar: () => null }));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false }) }));
vi.mock("@/components/usage-limit-banner", () => ({ UsageLimitBanner: () => <p data-testid="plan-limit">limit</p> }));
vi.mock("@/components/legal-hold-banner", () => ({ LegalHoldBanner: () => <p data-testid="legal-hold">hold</p> }));
vi.mock("@/components/error-boundary", () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => children }));

let root: Root | null = null;
let el: HTMLDivElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  el?.remove();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function renderShell(build: string): Promise<HTMLDivElement> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubEnv("VITE_ACREOS_BUILD", build);
  vi.resetModules();
  const { PageShell } = await import("../../client/src/components/page-shell");
  const host = document.createElement("div");
  el = host;
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<PageShell label="P"><p>body</p></PageShell>));
  return host;
}

describe("the plan-limit banner by build", () => {
  it("customers see it; the founder console does not, and keeps the legal-hold banner", async () => {
    const customer = await renderShell("customer");
    expect(customer.querySelector('[data-testid="plan-limit"]')).not.toBeNull();
    await act(async () => root!.unmount());
    const founder = await renderShell("founder");
    expect(founder.querySelector('[data-testid="plan-limit"]')).toBeNull();
    expect(founder.querySelector('[data-testid="legal-hold"]')).not.toBeNull();
  });

  it("the reason still holds: the founder account has no metered limit", () => {
    for (const r of ["leads", "properties", "notes", "ai_requests", "campaigns", "sequences"] as const) {
      expect(FOUNDER_TIER_LIMITS[r], r).toBeNull();
    }
  });
});
