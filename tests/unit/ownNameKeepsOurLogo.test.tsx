/**
 * @vitest-environment jsdom
 *
 * The menu and setup show a white-label tenant's name instead of our logo. A
 * workspace that saved our own product name as its brand is not white-labeled:
 * it keeps the logo. This runs the real hook; only the network read is faked.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => ({ config: null as null | { brandName?: string } }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQuery: () => ({ data: { config: saved.config } }),
}));

import { useBrandName, useWhiteLabelName } from "../../client/src/hooks/use-white-label";

function read(config: typeof saved.config): { name: string | undefined; brand: string } {
  saved.config = config;
  let seen: { name: string | undefined; brand: string } | null = null;
  function Probe() {
    seen = { name: useWhiteLabelName(), brand: useBrandName() };
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  act(() => root.unmount());
  return seen!;
}

describe("whose name stands where our logo goes", () => {
  it("is nobody's on an ordinary workspace", () => {
    expect(read(null).name).toBeUndefined();
  });

  it("is the tenant's on a white-label workspace", () => {
    expect(read({ brandName: "Prairie Ledger" })).toEqual({ name: "Prairie Ledger", brand: "Prairie Ledger" });
  });

  it("is nobody's when the saved brand is our own product name", () => {
    const ours = read(null).brand;
    expect(ours).not.toBe("");
    expect(read({ brandName: ours })).toEqual({ name: undefined, brand: ours });
  });
});
