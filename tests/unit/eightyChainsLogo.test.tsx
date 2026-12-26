// @vitest-environment jsdom
/**
 * The logo as a reader meets it: one named image, no typed name, one lit
 * parcel that stays lime whatever the colorway. And on a white-label
 * workspace, no product logo in the rail at all, collapsed or open (the
 * collapsed rail used to show the product's mark to the tenant's people).
 *
 * Mutation probes: drop the aria-label; fill the parcel with currentColor;
 * return the mark for a collapsed white-label rail.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const tenant = vi.hoisted(() => ({ brandName: undefined as string | undefined }));
vi.mock("@/hooks/use-white-label", () => ({ useWhiteLabelName: () => tenant.brandName, useBrandName: () => tenant.brandName ?? "Eighty Chains" }));

import { EightyChainsLogo, EightyChainsMark } from "../../client/src/components/eighty-chains-logo";
import { RailBrand } from "../../client/src/components/layout-sidebar";
import { EIGHTY_CHAINS_MARK_PATHS } from "../../shared/brandLogo";

let root: Root | null = null;
let host: HTMLDivElement | null = null;
function render(el: React.ReactElement): HTMLDivElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  tenant.brandName = undefined;
});

describe("the logo", () => {
  for (const variant of ["full", "mark", "auto"] as const) {
    it(`${variant}: one image named Eighty Chains, with no typed name`, () => {
      const el = render(<EightyChainsLogo variant={variant} />);
      const imgs = el.querySelectorAll('[role="img"]');
      expect(imgs).toHaveLength(1);
      expect(imgs[0].getAttribute("aria-label")).toBe("Eighty Chains");
      expect(el.textContent).toBe("");
      for (const svg of el.querySelectorAll("svg")) expect(svg.getAttribute("aria-hidden")).toBe("true");
    });
  }

  it("lights exactly one parcel, in the logo's own lime; the land follows the text color", () => {
    const paths = [...render(<EightyChainsMark />).querySelectorAll("path")];
    expect(paths.map((p) => [p.getAttribute("d"), p.getAttribute("fill")])).toEqual([
      [EIGHTY_CHAINS_MARK_PATHS.land, "currentColor"],
      [EIGHTY_CHAINS_MARK_PATHS.parcel, "#BFE04A"],
    ]);
  });
});

describe("the rail", () => {
  it("shows the logo on an ordinary workspace", () => {
    for (const collapsed of [false, true]) {
      const el = render(<RailBrand collapsed={collapsed} />);
      expect(el.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Eighty Chains");
      act(() => root?.unmount());
    }
  });

  it("shows only the tenant's brand on a white-label workspace", () => {
    tenant.brandName = "Prairie Ledger";
    for (const [collapsed, text] of [[false, "Prairie Ledger"], [true, "P"]] as const) {
      const el = render(<RailBrand collapsed={collapsed} />);
      expect(el.textContent).toBe(text);
      expect(el.querySelector("svg, img, [role=img]")).toBeNull();
      expect(el.innerHTML).not.toContain("Eighty Chains");
      act(() => root?.unmount());
    }
  });
});
