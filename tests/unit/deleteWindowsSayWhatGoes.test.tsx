// @vitest-environment jsdom
/** The windows that ask before a delete: what goes with a property, and the Leads page's list of deleted leads. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-persona", () => ({ useTerm: (key: string) => (key.endsWith("plural") ? "Deals" : "Deal") }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
import { DeletePropertiesDialog } from "../../client/src/components/properties/delete-properties-dialog";
import { DeletedLeads } from "../../client/src/components/leads/deleted-leads";
import { useDeleteProperty } from "../../client/src/hooks/use-properties";
import { goesWithProperties } from "../../client/src/lib/deal-endings";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// 2027-01-02: its rehab project leaves the rehabs list with it, so the window counts and sends that too.
type Going = { deals: number; closed: number; documentsOut: number; rehabs: number };
type Answer = (url: string, init?: RequestInit) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const pause = (ms = 40) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
let root: Root;
let answer: Answer;
let calls: string[];

beforeEach(() => {
  calls = [];
  h.toast.mockReset();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}${init?.body ? ` ${String(init.body)}` : ""}`);
    return answer(String(url), init);
  });
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); queryClient.clear(); vi.unstubAllGlobals(); });

async function render(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>));
}
const dialog = () => document.querySelector('[role="alertdialog"]');
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
const press = async (name: string) => { await act(async () => button(name)!.click()); await pause(); };

describe("deleting a property", () => {
  function Ask({ ids = [7] }: { ids?: number[] }) {
    const [open, setOpen] = useState(true);
    const { mutateAsync } = useDeleteProperty();
    return (
      <DeletePropertiesDialog ids={open ? ids : []} title="Delete Property" question="Delete it?" confirmLabel="Delete now"
        onDelete={(shown) => mutateAsync({ id: ids[0], shown })} onClose={() => setOpen(false)} />
    );
  }

  it("says how many deals go, and can't be pressed until that is known", async () => {
    let release!: (r: Response) => void;
    answer = (url) => (url.endsWith("/delete-preview") ? new Promise((r) => { release = r; }) : new Response(null, { status: 204 }));
    await render(<Ask />);
    await pause();
    expect(dialog()?.textContent).toContain("Checking which deals go with it…");
    expect(button("Delete now")?.hasAttribute("disabled")).toBe(true);
    release(json({ deals: 2, closed: 1, documentsOut: 1, rehabs: 0 }));
    await pause();
    expect(dialog()?.textContent).toContain("This also deletes its 2 deals, 1 of them closed. 1 document is out for signature now. Any document still out for signature is withdrawn");
    await press("Delete now");
    expect(calls).toEqual(['POST /api/properties/delete-preview {"ids":[7]}', "DELETE /api/properties/7?deals=2&closed=1&documentsOut=1&rehabs=0"]);
    expect(dialog()).toBeNull();
  });

  it("when the count can't be read it says so, and waits for a retry", async () => {
    let working = false;
    answer = () => (working ? json({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 }) : json({ message: "No" }, 400));
    await render(<Ask />);
    await pause(600);
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("We couldn't check which deals go with it, so nothing can be deleted yet.");
    expect(button("Delete now")?.hasAttribute("disabled")).toBe(true);
    working = true;
    await press("Retry");
    expect(dialog()?.textContent).toContain("No deals go with it.");
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
    expect(button("Delete now")?.hasAttribute("disabled")).toBe(false);
  });

  it("when a deal was added since, it stays open with the new count and sends that one next", async () => {
    const now: Going = { deals: 1, closed: 1, documentsOut: 0, rehabs: 0 };
    answer = (url) => {
      if (url.endsWith("/delete-preview")) return json({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 });
      return url.includes("deals=1") ? new Response(null, { status: 204 }) : json({ error: "CONFLICT", message: "Changed", details: { code: "DEALS_GOING_CHANGED", now } }, 409);
    };
    await render(<Ask />);
    await pause();
    await press("Delete now");
    expect(dialog()?.querySelector('[role="status"]')?.textContent).toContain("nothing was deleted");
    expect(dialog()?.textContent).toContain("This also deletes its 1 deal, which is closed.");
    expect(h.toast).not.toHaveBeenCalled();
    await press("Delete now");
    expect(calls.at(-1)).toBe("DELETE /api/properties/7?deals=1&closed=1&documentsOut=0&rehabs=0");
    expect(dialog()).toBeNull();
  });

  it("says its rehab project leaves the list, sends that it did, and the list and the Today card are read again", async () => {
    answer = (url) => (url.endsWith("/delete-preview") ? json({ deals: 0, closed: 0, documentsOut: 0, rehabs: 1 }) : new Response(null, { status: 204 }));
    for (const key of ["/api/rehabs", "/api/flipper/dashboard"]) queryClient.setQueryData([key], {});
    await render(<Ask />);
    await pause();
    expect(dialog()?.textContent).toContain("Its rehab project also leaves your rehabs list and totals.");
    await press("Delete now");
    expect(calls.at(-1)).toBe("DELETE /api/properties/7?deals=0&closed=0&documentsOut=0&rehabs=1");
    for (const key of ["/api/rehabs", "/api/flipper/dashboard"]) expect(queryClient.getQueryState([key])?.isInvalidated, key).toBe(true);
  });

  it("any other refusal is said, and the window closes", async () => {
    answer = (url) => (url.endsWith("/delete-preview") ? json({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 }) : json({ message: "This property secures a live note." }, 400));
    await render(<Ask />);
    await pause();
    await press("Delete now");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining("secures a live note") }));
    expect(dialog()).toBeNull();
  });

  it.each<[Going, number, string]>([
    [{ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 }, 2, "No deals go with them."],
    [{ deals: 3, closed: 0, documentsOut: 2, rehabs: 0 }, 2, "This also deletes their 3 deals. 2 documents are out for signature now."],
    [{ deals: 2, closed: 2, documentsOut: 0, rehabs: 0 }, 1, "This also deletes its 2 deals, all of them closed. Any document still out"],
    [{ deals: 0, closed: 0, documentsOut: 0, rehabs: 1 }, 1, "No deals go with it. Its rehab project also leaves your rehabs list and totals."],
    [{ deals: 1, closed: 0, documentsOut: 0, rehabs: 2 }, 3, "is removed too. Their 2 rehab projects also leave your rehabs list and totals."],
  ])("words for %j over %i", (going, properties, words) => {
    expect(goesWithProperties(going, properties, "deal", "deals")).toContain(words);
  });
});

describe("the list of deleted leads", () => {
  const lead = (id: number, firstName: string, over = {}) => ({ id, firstName, lastName: "Reed", email: `${firstName.toLowerCase()}@example.com`, phone: null, city: "Show Low", state: "AZ", deletedAt: "2026-06-01T18:00:00Z", ...over });
  let rows: ReturnType<typeof lead>[];
  beforeEach(() => {
    rows = [lead(1, "Ann"), lead(2, "Bo")];
    answer = (url, init) => {
      if (init?.method === "PATCH") { rows = rows.filter((r) => !url.includes(`/${r.id}/`)); return json({}); }
      return json(rows);
    };
  });
  const names = () => [...document.querySelectorAll('[data-testid^="row-deleted-lead-"] p:first-child')].map((p) => p.textContent);

  it("brings one back, and the list follows", async () => {
    await render(<DeletedLeads search="" onShowAll={() => undefined} />);
    await pause();
    expect(names()).toEqual(["Ann Reed", "Bo Reed"]);
    expect(document.body.textContent).toContain("Deleted Jun 1, 2026");
    await press("Restore Bo Reed");
    expect(calls).toContain("PATCH /api/leads/2/restore");
    expect(names()).toEqual(["Ann Reed"]);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Lead restored" }));
  });

  it("a refused restore is said, and the lead stays listed", async () => {
    answer = (_url, init) => (init?.method === "PATCH" ? json({ message: "You can't change this lead." }, 403) : json(rows));
    await render(<DeletedLeads search="" onShowAll={() => undefined} />);
    await pause();
    await press("Restore Ann Reed");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't restore that lead" }));
    expect(names()).toEqual(["Ann Reed", "Bo Reed"]);
  });

  it("follows the search box, and shows fifty at a time", async () => {
    rows = Array.from({ length: 60 }, (_, i) => lead(i + 1, i === 59 ? "Zelda" : `Ann${i}`));
    await render(<DeletedLeads search="" onShowAll={() => undefined} />);
    await pause();
    expect(names()).toHaveLength(50);
    await press("Show more (10 left)");
    expect(names()).toHaveLength(60);
    await act(async () => root.unmount());
    await render(<DeletedLeads search=" zelda reed " onShowAll={() => undefined} />);
    await pause();
    expect(names()).toEqual(["Zelda Reed"]);
  });

  it("none, and a list that couldn't be read, are told apart", async () => {
    rows = [];
    const all = vi.fn();
    await render(<DeletedLeads search="" onShowAll={all} />);
    await pause();
    expect(document.body.textContent).toContain("No deleted leads");
    await press("Show all leads");
    expect(all).toHaveBeenCalled();
    await act(async () => root.unmount());
    queryClient.clear();
    answer = () => json({ message: "No" }, 403);
    await render(<DeletedLeads search="" onShowAll={all} />);
    await pause(600);
    expect(document.querySelector('[data-testid="error-deleted-leads"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("No deleted leads");
  });
});
