// @vitest-environment jsdom
/**
 * The Data export page offers an archive that is already built (2027-01-01).
 *
 * It stopped waiting after three minutes and said to start again, and on
 * coming back it offered only a new one, though a finished file keeps for
 * seven days. The rendered page, over a served job list.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast: (...a: unknown[]) => toast(...a) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

import DataExportPage from "../../client/src/pages/data-export";

const NOW = new Date("2027-01-10T18:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString();
type Job = { id: number; status: string; params: Record<string, unknown>; createdAt: string; expiresAt: string | null };
const job = (id: number, status: string, over: Partial<Job> = {}): Job =>
  ({ id, status, params: {}, createdAt: at(-1), expiresAt: status === "completed" ? at(6) : null, ...over });

let jobs: Job[] | "fails" = [];
let downloadStatus = 200;
let lookFails = false;
const calls: string[] = [];
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  jobs = [];
  downloadStatus = 200;
  lookFails = false;
  calls.length = 0;
  toast.mockReset();
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/download")) return downloadStatus === 200 ? new Response("zip") : json({ message: "Archive expired or unavailable" }, downloadStatus);
    if (jobs === "fails") return json({ message: "no" }, 500);
    if (url === "/api/export/everything") {
      jobs = [job(50, "queued", { createdAt: new Date().toISOString() }), ...jobs];
      return json({ jobId: 50, status: "queued" }, 202);
    }
    if (url === "/api/export/jobs") return json({ jobs });
    if (lookFails) return json({ message: "no" }, 503);
    return json(jobs.find((j) => url === `/api/export/jobs/${j.id}`) ?? {});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const res = await fetch(queryKey.join("/"));
          if (!res.ok) throw new Error(`${res.status}: no`);
          return res.json();
        },
      },
    },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => {
  await act(async () => root.render(<QueryClientProvider client={client}><DataExportPage /></QueryClientProvider>));
  await pass(20);
};
const q = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const click = async (id: string) => { await act(async () => q<HTMLButtonElement>(id)!.click()); await pass(20); };

describe("a finished archive is offered, not rebuilt", () => {
  it("on coming back: the newest full archive still kept, with its date, downloads without a new build", async () => {
    jobs = [
      job(9, "completed", { params: { entityTypes: ["leads"] }, createdAt: at(0) }), // not the full archive
      job(8, "completed", { params: { includeAttachments: false }, createdAt: at(0) }), // nor is this
      job(7, "completed"),
      job(6, "completed", { createdAt: at(-3), expiresAt: at(4) }),
    ];
    await open();
    expect(q("archive-ready")!.textContent).toMatch(/Jan 9, 2027.*ready until Jan 16, 2027/);
    expect(q("button-download-archive")!.textContent).toContain("Build a new archive");
    await click("button-download-ready-archive");
    expect(calls).toContain("GET /api/export/jobs/7/download");
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("an expired one is not offered", async () => {
    jobs = [job(7, "completed", { createdAt: at(-8), expiresAt: at(-1) })];
    await open();
    expect(q("archive-ready")).toBeNull();
    expect(q("button-download-archive")!.textContent).toContain("Download archive");
  });

  it("when the wait runs out it says the build goes on, then offers the file", async () => {
    await open();
    await click("button-download-archive");
    await pass(200_000);
    expect(toast).not.toHaveBeenCalled();
    expect(host.textContent).not.toMatch(/start(s)? a fresh job|try again/i);
    expect(q("text-archive-building")!.textContent).toContain("still being built");
    expect(q<HTMLButtonElement>("button-download-archive")!.disabled).toBe(true);
    jobs = [job(50, "completed", { createdAt: new Date().toISOString(), expiresAt: at(7) })];
    await pass(6_000);
    expect(q("text-archive-building")).toBeNull();
    expect(q("archive-ready")).not.toBeNull();
    await click("button-download-ready-archive");
    expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    expect(calls).toContain("GET /api/export/jobs/50/download");
  });

  it("one look that fails is not an error: the build goes on and the list takes over", async () => {
    await open();
    await click("button-download-archive");
    lookFails = true;
    await pass(2_100);
    lookFails = false;
    await pass(6_000);
    expect(toast).not.toHaveBeenCalled();
    expect(q("text-archive-building")!.textContent).toContain("still being built");
  });

  it("one that stopped while they were away is said to have stopped", async () => {
    jobs = [job(7, "failed"), job(6, "completed", { createdAt: at(-2), expiresAt: at(5) })];
    await open();
    expect(q("text-archive-stopped")!.textContent).toContain("didn't finish");
    expect(q("archive-ready")).not.toBeNull(); // the older one still is
    expect(q<HTMLButtonElement>("button-download-archive")!.disabled).toBe(false);
  });

  it("a download that is refused, and a list that cannot be read, are said as such", async () => {
    jobs = [job(7, "completed")];
    downloadStatus = 410;
    await open();
    await click("button-download-ready-archive");
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't download your archive", variant: "destructive" }));
    expect(host.textContent).not.toContain("Archive downloaded");
    jobs = "fails";
    await act(async () => { await client.resetQueries(); });
    await pass(20);
    expect(q("archive-jobs-error")).not.toBeNull();
    expect(q("archive-ready")).toBeNull();
  });
});

describe("the page says what the archive holds and what it does not", () => {
  it("names the emails, call notes and offers, and what is left out", async () => {
    await open();
    const copy = host.textContent!.replace(/\s+/g, " ");
    for (const held of ["offers and offer letters", "emails, texts, call notes"]) expect(copy).toContain(held);
    const left = copy.slice(copy.indexOf("Left out:"));
    for (const out of ["dates of birth", "conversations with Pax", "sequence email", "call transcripts", "postal mail history", "rehab budgets", "buyers"]) expect(left, out).toContain(out);
  });
});
