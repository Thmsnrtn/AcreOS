// @vitest-environment jsdom
/**
 * A listing can be changed, put back on the market and offered in a state whose
 * rule has to be read first (2026-12-31).
 *
 * The routes for all three existed. No screen could change a listing, a
 * withdrawn one had no way back, and where the state's rule only asks to be
 * read, the screen showed a refusal with nothing to press.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/queryClient";
import { useStateRuleQuestion } from "@/components/state-rule-question";
import ListingsPage from "@/pages/listings";
import type { PropertyListing } from "@shared/schema";

const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string; url: string; body: unknown }>, refuse: null as Error | null, pick: null as ((id: number) => void) | null, toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ toast: h.toast, useToast: () => ({ toast: h.toast, toasts: [], dismiss: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/hooks/use-properties", () => ({
  usePropertiesByIds: () => ({ data: new Map([[3, { id: 3, county: "Pima", state: "AZ" }]]) }),
  useProperty: () => ({ data: undefined }),
  usePropertySearch: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/components/property-combobox", () => ({ PropertyCombobox: ({ onChange }: { onChange: (id: number) => void }) => { h.pick = onChange; return null; } }));
vi.mock("@/lib/queryClient", async (orig) => ({
  ...(await orig<typeof import("@/lib/queryClient")>()),
  apiRequest: async (method: string, url: string, body?: unknown) => {
    h.calls.push({ method, url, body });
    if (h.refuse) throw h.refuse;
    return { json: async () => ({}) };
  },
}));

const listing = (over: Partial<PropertyListing> = {}): PropertyListing =>
  ({
    id: 5, organizationId: 7, propertyId: 3, title: "Ten quiet acres", description: "Flat.", askingPrice: "25000.00", minimumPrice: "21000",
    sellerFinancingAvailable: false, downPaymentMin: null, monthlyPaymentMin: null, interestRate: null, termMonths: null,
    photos: [{ url: "https://a.example/1.jpg", isPrimary: true, order: 0, caption: "The road" }],
    status: "draft", syndicationTargets: [], publishedAt: null, soldAt: null, viewCount: 0, inquiryCount: 0, ...over,
  }) as unknown as PropertyListing;

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (id: string) => {
  const el = byId(id);
  expect(el, id).not.toBeNull();
  await act(async () => { el!.click(); });
  await settle();
};
const type = async (id: string, value: string) => {
  const el = byId(id) as HTMLInputElement | HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const show = async (rows: PropertyListing[]) => {
  client.setQueryData(["/api/listings"], rows);
  await act(async () => { root.render(<QueryClientProvider client={client}><ListingsPage /></QueryClientProvider>); });
  await settle();
};
const refusal = (error: string, message: string, details?: Record<string, unknown>) => new ApiError(409, message, { error, message, statusCode: 409, details } as never);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  h.calls.length = 0;
  h.refuse = null;
  h.toast.mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("changing a listing", () => {
  it("opens with what was saved, sends the change and leaves out terms that are switched off", async () => {
    await show([listing()]);
    await press("button-edit-5");
    expect((byId("input-title") as HTMLInputElement).value).toBe("Ten quiet acres");
    expect(byId("select-property"), "a listing is never moved to another property").toBeNull();
    await type("input-asking-price", "23500");
    await press("button-submit-listing");
    expect(h.calls).toEqual([{
      method: "PUT",
      url: "/api/listings/5",
      body: {
        title: "Ten quiet acres", description: "Flat.", askingPrice: "23500", minimumPrice: "21000", sellerFinancingAvailable: false,
        photos: [{ url: "https://a.example/1.jpg", isPrimary: true, order: 0, caption: "The road" }],
      },
    }]);
    expect(byId("input-title"), "it closes").toBeNull();
  });

  it("a refusal says so and keeps what was typed", async () => {
    await show([listing()]);
    await press("button-edit-5");
    await type("input-title", "Ten acres on a paved road");
    h.refuse = refusal("BAD_REQUEST", "The price is too high.");
    await press("button-submit-listing");
    expect((byId("input-title") as HTMLInputElement).value).toBe("Ten acres on a paved road");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "destructive", description: expect.stringMatching(/The price is too high\..*still in the form/) }));
  });

  it("one already posted says the posted ads keep the old details", async () => {
    await show([listing({ status: "listed" })]);
    await press("button-edit-5");
    expect(document.body.textContent).toMatch(/Ads you already posted on other sites keep the old details/);
  });

  it("a loan term that isn't on the usual list still shows, and is sent back as it was", async () => {
    await show([listing({ sellerFinancingAvailable: true, interestRate: "8", termMonths: 75 })]);
    await press("button-edit-5");
    expect(byId("select-term-months")!.textContent).toContain("75 months");
    await press("button-submit-listing");
    expect(h.calls[0].body).toMatchObject({ termMonths: 75, interestRate: "8" });
  });

  it("a sold listing can't be changed", async () => {
    await show([listing({ status: "sold" })]);
    expect(byId("button-edit-5")).toBeNull();
    expect(byId("button-publish-5")).toBeNull();
  });
});

describe("a withdrawn listing", () => {
  it("can be put back on the market", async () => {
    await show([listing({ status: "withdrawn" })]);
    expect(byId("button-mark-listed-5")!.textContent).toContain("Put back on the market");
    await press("button-mark-listed-5");
    expect(h.calls).toEqual([{ method: "POST", url: "/api/listings/5/mark-listed", body: { ackComplianceWarning: false } }]);
  });
});

describe("reading the state's rule and stopping says nothing was done", () => {
  const stopAtTheRule = async () => {
    expect(byId("state-rule")).not.toBeNull();
    await press("button-confirm-cancel");
    expect(h.calls).toHaveLength(1);
    expect(h.toast).not.toHaveBeenCalled();
  };

  it("putting a listing back", async () => {
    await show([listing({ status: "withdrawn" })]);
    h.refuse = refusal("wholesaler_compliance_warn", "Read this first.");
    await press("button-mark-listed-5");
    await stopAtTheRule();
  });

  it("creating one: what was typed is still there", async () => {
    await show([]);
    await press("button-create-listing");
    await act(async () => { h.pick!(3); });
    await type("input-title", "Ten quiet acres");
    await type("input-asking-price", "25000");
    h.refuse = refusal("wholesaler_compliance_warn", "Read this first.");
    await press("button-submit-listing");
    await stopAtTheRule();
    expect((byId("input-title") as HTMLInputElement).value).toBe("Ten quiet acres");
  });
});

it("nothing counts views or inquiries, so none are shown or promised", async () => {
  await show([listing({ status: "listed" })]);
  expect(document.body.textContent).not.toMatch(/\b0 (views|inquir)/i);
  await press("button-unpublish-5");
  expect(document.body.textContent).not.toMatch(/view counts|inquir/i);
});

describe("a state's rule that has to be read first", () => {
  const WARN = refusal("wholesaler_compliance_warn", "California restricts advertising a contract you hold.", {
    recommendation: "Say you are selling the contract, not the land.", citation: "Cal. B&P 10131", attorneyReviewed: false,
  });
  let result: Promise<string | null | Error>;
  const sent: boolean[] = [];
  function Harness({ fail }: { fail: Error }) {
    const { sendAsking, question } = useStateRuleQuestion();
    return (
      <>
        <button data-testid="go" onClick={() => {
          result = sendAsking(async (read) => {
            sent.push(read);
            if (!read) throw fail;
            return "sent";
          }).catch((e: Error) => e);
        }}>go</button>
        {question}
      </>
    );
  }
  const start = async (fail: Error) => {
    sent.length = 0;
    await act(async () => root.render(<Harness fail={fail} />));
    await press("go");
  };

  it("shows the rule, and sends again only once they say they read it", async () => {
    await start(WARN);
    const words = document.body.textContent!;
    for (const part of ["California restricts advertising", "Say you are selling the contract", "Cal. B&P 10131", "no attorney has reviewed it", "records that you read it"]) expect(words).toContain(part);
    expect(sent).toEqual([false]);
    await press("button-confirm-action");
    expect(await result).toBe("sent");
    expect(sent).toEqual([false, true]);
  });

  it("stopping sends nothing more", async () => {
    await start(WARN);
    await press("button-confirm-cancel");
    expect(await result).toBeNull();
    expect(sent).toEqual([false]);
  });

  it("a state that blocks it is a refusal, not a question", async () => {
    const blocked = refusal("wholesaler_compliance_blocked", "Illinois needs a license for this.");
    await start(blocked);
    expect(await result).toBe(blocked);
    expect(byId("confirm-dialog-title")).toBeNull();
  });
});
