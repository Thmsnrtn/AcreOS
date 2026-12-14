// @vitest-environment jsdom
/**
 * The compliance panel's consent rate is shown only when there is one.
 *
 * TcpaCompliancePanel computed `withConsent / total` client-side: an empty
 * lead book (0 of 0) rendered "NaN%", with a NaN progress bar, and the panel
 * showed "0%" before the figures arrived. It now shows "—" and no bar until
 * there is a rate.
 *
 * Mounts the real ComplianceSettings, switches to the TCPA tab, and serves the
 * stats route's response shape through a stubbed fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { ComplianceSettings } from "../../client/src/components/compliance-settings";
import { getQueryFn } from "../../client/src/lib/queryClient";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mountTcpaTab(stats: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/api/compliance/tcpa/stats")) return json(stats);
      return json([]);
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) } } });
  await act(async () => {
    root!.render(
      React.createElement(QueryClientProvider, { client: qc }, React.createElement(TooltipProvider, null, React.createElement(ComplianceSettings))),
    );
  });
  const tab = container!.querySelector('[data-testid="button-tab-tcpa"]') as HTMLButtonElement | null;
  expect(tab).not.toBeNull();
  await act(async () => {
    tab!.click();
  });
  await flush();
}

const rate = () => container!.querySelector('[data-testid="text-consent-rate"]')?.textContent;
const bar = () => container!.querySelector('[role="progressbar"][aria-labelledby="consent-rate-label"]');

describe("TCPA consent rate", () => {
  it("an empty book shows no rate and no bar, never NaN%", async () => {
    await mountTcpaTab({ total: 0, withConsent: 0, withoutConsent: 0, optedOut: 0 });
    expect(rate()).toBe("—");
    expect(bar()).toBeNull();
    expect(container!.textContent).not.toContain("NaN");
  });

  it("a book with leads shows its rate and the bar", async () => {
    await mountTcpaTab({ total: 8, withConsent: 6, withoutConsent: 2, optedOut: 1 });
    expect(rate()).toBe("75.0%");
    expect(bar()?.getAttribute("aria-valuenow")).toBe("75");
  });
});
