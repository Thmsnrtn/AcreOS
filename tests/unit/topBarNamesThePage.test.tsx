// @vitest-environment jsdom
/**
 * The top bar and the browser tab carry the name of the page on screen.
 *
 * A page sets its title in an effect that runs AFTER the shell inside it has
 * drawn. The shell read the title once, so the bar showed the product's tagline
 * on a fresh load and the page before on a move.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false }) }));
vi.mock("@/components/usage-limit-banner", () => ({ UsageLimitBanner: () => null }));
vi.mock("@/components/legal-hold-banner", () => ({ LegalHoldBanner: () => null }));
vi.mock("@/components/error-boundary", () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/theme-settings", () => ({ ThemeSettings: () => null }));
vi.mock("@/components/org-switcher", () => ({ OrgSwitcher: () => null }));
vi.mock("@/components/persona-switcher", () => ({ PersonaSwitcher: () => null }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: true }) }));

import { PageShell } from "../../client/src/components/page-shell";
import { useDocumentTitle } from "../../client/src/hooks/use-document-title";

const TAGLINE = "RangeMeridian — The Operating System for Land Investors";
let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.title = TAGLINE;
  // The bar is not drawn on the public pages, "/" among them.
  window.history.replaceState(null, "", "/portfolio-health");
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

function Titled({ title }: { title: string }) {
  useDocumentTitle(title);
  return <PageShell><p>body</p></PageShell>;
}
const Labelled = ({ label }: { label: string }) => <PageShell label={label}><p>body</p></PageShell>;
const show = async (page: React.ReactElement) => {
  await act(async () => root.render(page));
  // The title is followed by a MutationObserver, which reports after the commit.
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
/** What the bar says, and what the page's main region is called. */
const names = () => [el.querySelector("header")?.textContent?.trim(), el.querySelector("main")?.getAttribute("aria-label")];

describe("the name of the page", () => {
  it("is the page's own title on a fresh load", async () => {
    await show(<Titled title="Portfolio health" />);
    expect(names()).toEqual(["Portfolio health", "Portfolio health"]);
    expect(document.title).toBe("Portfolio health · RangeMeridian");
  });

  it("follows a move to another page, and a title that changes", async () => {
    await show(<Titled key="a" title="Portfolio health" />);
    await show(<Titled key="b" title="Deal" />);
    expect(names()).toEqual(["Deal", "Deal"]);
    await show(<Titled key="b" title="Bastrop 10 acres" />);
    expect(names()).toEqual(["Bastrop 10 acres", "Bastrop 10 acres"]);
  });

  it("is never the product's tagline", async () => {
    await show(<PageShell><p>body</p></PageShell>);
    expect(names()).toEqual(["", "Main content"]);
  });

  it("a page that only labels its shell names the browser tab too", async () => {
    await show(<Labelled label="Import data" />);
    expect(names()).toEqual(["Import data", "Import data"]);
    expect(document.title).toBe("Import data · RangeMeridian");
  });

  it("a tab inside a page leaves the page's name alone", async () => {
    // Opened after the page, so nothing sets the page's own name again after it.
    await show(<PageShell label="Deals"><p>summary</p></PageShell>);
    await show(<PageShell label="Deals"><PageShell embedded label="Leads"><p>tab</p></PageShell></PageShell>);
    expect(names()[0]).toBe("Deals");
    expect(document.title).toBe("Deals · RangeMeridian");
  });

  it("the product is named once in the browser tab", async () => {
    await show(<Titled title="Tenants — RangeMeridian" />);
    expect(document.title).toBe("Tenants · RangeMeridian");
  });
});
