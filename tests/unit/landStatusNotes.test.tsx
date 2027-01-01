// @vitest-environment jsdom
/**
 * The Land status box: choosing a status opens a confirm window at once. The
 * box for verification notes used to sit on the card behind that window, where
 * nobody could type, and Cancel took it away, so the audit log never got a note.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Property } from "@shared/schema";

const H = vi.hoisted(() => ({ apiRequest: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => ({ ...(await original<object>()), apiRequest: H.apiRequest }));
vi.mock("@/hooks/use-toast", () => ({ toast: H.toast, useToast: () => ({ toast: H.toast }) }));
// jsdom can't open the styled menu; a plain one makes the same choice.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) => (
    <select data-testid="land-status-select" value={value} onChange={(e) => onValueChange(e.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}));

import { LandStatusVerificationCard } from "@/components/parcels/land-status-card";
import { ApiError } from "@/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
const q = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });

async function change(el: HTMLElement | null, value: string, proto: object, event: string) {
  expect(el).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event(event, { bubbles: true }));
  });
}
const choose = (status: string) => change(q("land-status-select"), status, HTMLSelectElement.prototype, "change");
const type = (words: string) => change(q("land-status-notes"), words, HTMLTextAreaElement.prototype, "input");
const click = async (el: HTMLElement | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => el!.click());
  await settle();
};
const cancel = () => click([...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel"));

beforeEach(async () => {
  vi.clearAllMocks();
  H.apiRequest.mockResolvedValue({ json: async () => ({ id: 91, landStatus: "tribal_trust" }) });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <LandStatusVerificationCard property={{ id: 91, landStatus: "unknown" } as Property} />
      </QueryClientProvider>,
    );
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("verification notes on a land status change", () => {
  it("are typed in the confirm window, and saved with the status", async () => {
    await choose("tribal_trust");
    const box = q<HTMLTextAreaElement>("land-status-notes");
    expect(box?.closest('[role="alertdialog"]'), "the notes box is behind the confirm window").not.toBeNull();
    expect(document.querySelector('label[for="land-status-notes"]')?.closest('[role="alertdialog"]')).not.toBeNull();
    // The server takes 2000 characters; the box stops there instead of failing the save.
    expect(box?.maxLength).toBe(2000);
    await type("  Confirmed with the realty office  ");
    await click(q("land-status-confirm"));
    expect(H.apiRequest.mock.calls).toEqual([
      ["PATCH", "/api/properties/91/land-status", { landStatus: "tribal_trust", verificationNotes: "Confirmed with the realty office" }],
    ]);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("are left out when nothing was typed", async () => {
    await choose("fee");
    await click(q("land-status-confirm"));
    expect(H.apiRequest.mock.calls[0][2]).toEqual({ landStatus: "fee", verificationNotes: undefined });
  });

  it("belong to the change they were typed for: Cancel saves nothing and clears them", async () => {
    await choose("tribal_trust");
    await type("Wrong parcel");
    await cancel();
    expect(H.apiRequest).not.toHaveBeenCalled();
    await choose("fee");
    expect(q<HTMLTextAreaElement>("land-status-notes")?.value).toBe("");
  });

  it("stay in the box when the save is refused, and the reason is shown", async () => {
    const said = "This property is locked while its deal closes.";
    H.apiRequest.mockRejectedValue(new ApiError(409, said, { error: "conflict", message: said, statusCode: 409 }));
    await choose("tribal_trust");
    await type("Keep me");
    await click(q("land-status-confirm"));
    expect(q<HTMLTextAreaElement>("land-status-notes")?.value).toBe("Keep me");
    expect(H.toast.mock.calls.at(-1)![0]).toMatchObject({ title: "Couldn't update land status", description: said });
  });
});
