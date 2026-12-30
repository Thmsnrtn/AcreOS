// @vitest-environment jsdom
/** Saving a sale on a lot's own page refreshes the parent's lots and Finance, which now read it from there. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { EditPropertyButton } from "../../client/src/components/properties/property-edit-dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no matchMedia; the dialog asks it whether this is a phone.
window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });

it("a saved sold price marks the lot table and both Finance summaries stale, and nothing else on the parcel", async () => {
  const saved: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") saved.push(JSON.parse(String(init.body)));
    return new Response("{}");
  });
  const client = new QueryClient();
  const keys = [["/api/parcels", 9, "subdivision"], ["/api/lots/economics-summary"], ["/api/finance/portfolio-summary"], ["/api/parcels", 9, "buildability"], ["/api/parcels", 9, "basis-allocation"]];
  for (const k of keys) client.setQueryData(k, {});
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const lot = { id: 11, status: "sold", apn: "A-11", sizeAcres: "5", county: "Llano", state: "TX" } as Parameters<typeof EditPropertyButton>[0]["property"];
  await act(async () => root.render(<QueryClientProvider client={client}><EditPropertyButton property={lot} /></QueryClientProvider>));
  await act(async () => document.querySelector<HTMLElement>('[data-testid="button-edit-property"]')!.click());
  await tick();
  const price = document.querySelector<HTMLInputElement>('[data-testid="input-edit-soldPrice"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(price, "30000");
    price.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector<HTMLElement>('[data-testid="button-save-property"]')!.click());
  for (let i = 0; i < 50 && saved.length === 0; i++) await tick();
  await tick();
  expect(saved).toEqual([{ soldPrice: "30000" }]);
  expect(keys.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true, true, false, true]);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
