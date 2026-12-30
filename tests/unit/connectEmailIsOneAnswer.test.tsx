// @vitest-environment jsdom
/**
 * A customer who has not connected email is told one thing, everywhere, and it
 * is true (2026-12-30): add your own Amazon SES account, in a place that exists.
 *
 * Refusals sent people to "Settings → Connections", which is not a page, or told
 * them to verify a sending domain, which no screen can do. The Inbox and the
 * campaign form answered from the platform's own accounts, not the customer's.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";
import { CONNECT_EMAIL_HOW } from "../../server/services/connectEmailWords";
import { PLACE_TEXT } from "../../server/services/paxPlaces";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");

/** Every source file a customer could be answered from. */
function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [relative(ROOT, join(ROOT, path))] : [];
  });
}

const NOT_A_PLACE = /Settings\s*(→|->|>|&rarr;|\u2192)\s*Connections/;
const NOT_A_STEP = /verify (your|a) sending domain/i;

describe("where to connect email", () => {
  it("names the page the settings directory names", () => {
    expect(CONNECT_EMAIL_HOW).toContain(PLACE_TEXT.byok);
    expect(CONNECT_EMAIL_HOW).toMatch(/^Connect your email first: .*Amazon SES/);
  });

  it("no message sends anyone to a page or a step that does not exist", () => {
    const files = ["server", "client/src", "shared"].flatMap(sources);
    for (const known of ["server/services/emailService.ts", "server/routes-buyer-blasts.ts", "server/ai/supportAgent.ts", "client/src/pages/inbox.tsx"]) {
      expect(files).toContain(known);
    }
    expect(files.length).toBeGreaterThan(1500);
    const wrong = files.flatMap((file) => {
      const code = stripComments(readFileSync(join(ROOT, file), "utf8"));
      return [NOT_A_PLACE, NOT_A_STEP].filter((re) => re.test(code)).map((re) => `${file}: ${re}`);
    });
    expect(wrong).toEqual([]);
  });

  it("the rule sees the sentences it was written for", () => {
    expect("Connect your email in Settings → Connections so statements").toMatch(NOT_A_PLACE);
    expect("Settings &rarr; Connections").toMatch(NOT_A_PLACE);
    expect("Verify your sending domain (contact support to set it up)").toMatch(NOT_A_STEP);
  });
});

describe("the Inbox and the campaign form", () => {
  let root: Root;
  let container: HTMLDivElement;
  let status: { email: boolean; sms: boolean } | null;
  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
    class Observer { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
    vi.stubGlobal("ResizeObserver", Observer);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/integrations/status")) {
        return new Response(JSON.stringify(status ?? { error: "x" }), { status: status ? 200 : 500, headers: { "Content-Type": "application/json" } });
      }
      const body = /\/api\/campaigns(\?|$)/.test(url) ? []
        : url.includes("/api/me/permissions") ? { role: "owner", permissions: { canCreateCampaign: true } }
        : url.includes("/api/leads") ? { data: [], total: 0 }
        : url.includes("templates") ? { en: { direct_mail: [], email: [], sms: [] }, es: { direct_mail: [], email: [], sms: [] } } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const show = async (node: React.ReactNode) => {
    const { getQueryFn } = await import("../../client/src/lib/queryClient");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) } } });
    await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
    await act(async () => { await vi.waitFor(() => expect(client.isFetching()).toBe(0)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };
  const both = async (channel: "email" | "sms") => {
    const { ProviderReadinessBanner, ProviderStatusIndicator } = await import("../../client/src/components/provider-readiness-banner");
    await show(<><ProviderStatusIndicator channel={channel} /><ProviderReadinessBanner channel={channel} /></>);
  };

  it("each channel answers for itself, and links to the page that connects it", async () => {
    status = { email: false, sms: true };
    await both("email");
    expect(byId("indicator-email-missing")!.textContent).toBe("Email not connected");
    expect(byId("banner-connect-email")!.textContent).toContain("Connect Amazon SES to send");
    expect(byId("link-connect-email")!.getAttribute("href")).toBe("/settings/byok");
    await act(async () => root.unmount());
    root = createRoot(container);
    await both("sms");
    expect(byId("indicator-sms-ready")!.textContent).toBe("Texts ready");
    expect(byId("banner-connect-sms")).toBeNull();
  });

  it("says nothing while the answer is unknown: not ready, and not missing", async () => {
    status = null;
    await both("email");
    expect(container.textContent).toBe("");
  });

  it.each([
    [{ email: false, sms: false }, true],
    [{ email: true, sms: false }, false],
  ])("the campaign form with %o tells an email campaign to connect first: %s", async (answer, told) => {
    status = answer;
    const { CampaignsContent } = await import("../../client/src/components/campaigns-content");
    await show(<CampaignsContent />);
    await act(async () => byId("button-create-campaign")!.click());
    await act(async () => { await vi.waitFor(() => expect(byId("select-campaign-type")).not.toBeNull()); });
    const native = document.querySelector<HTMLSelectElement>("form select")!;
    // Not connected never greys the type out: the campaign can still be written.
    expect([...native.options].filter((o) => o.disabled).map((o) => o.value)).toEqual([]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(native, "email");
      native.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(byId("select-campaign-type")!.textContent).toContain("Email");
    const hint = byId("text-campaign-connect-first");
    expect(hint !== null).toBe(told);
    if (told) expect(hint!.querySelector("a")!.getAttribute("href")).toBe("/settings/byok");
  });
});
