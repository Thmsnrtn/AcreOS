// @vitest-environment jsdom
/**
 * Three small screens that lost something or made it up (2026-12-31).
 *
 * Several documents dropped together uploaded the first and said nothing about
 * the rest; a photo upload that stopped partway left its saved photos unseen;
 * and a parcel's owner was "Held 0 yrs" when nobody knew since when.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ toast, useToast: () => ({ toast }) }));

import { queryClient } from "../../client/src/lib/queryClient";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { DocumentsPanel } from "../../client/src/components/documents-panel";
import { RehabPhotoGallery } from "../../client/src/components/rehabs/rehab-photo-gallery";
import { ParcelBiography } from "../../client/src/components/parcels/parcel-biography";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Reply = { status: number; body: unknown };
let get: unknown = {};
let post: (form: FormData) => Reply = () => ({ status: 201, body: {} });
let calls: string[] = [];
let sent: string[] = [];
let host: HTMLDivElement;
let root: Root;

const file = (name: string, type = "application/pdf") => new File(["x"], name, { type });
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
async function until(done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await tick();
  expect(done()).toBe(true);
}
async function render(element: React.ReactElement) {
  await act(async () => { root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{element}</TooltipProvider></QueryClientProvider>); });
}
const reads = () => calls.filter((c) => c === "GET").length;

beforeEach(() => {
  calls = []; sent = []; toast.mockClear(); queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    calls.push(init?.method ?? "GET");
    const reply = init?.method === "POST" ? post(init.body as FormData) : { status: 200, body: get };
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("documents dropped together", () => {
  const refuse = (name: string, status: number, message: string) => {
    post = (form) => {
      const { name: got } = form.get("file") as File;
      sent.push(got);
      return got === name ? { status, body: { message } } : { status: 201, body: { document: { fileName: got } } };
    };
  };
  async function drop(...names: string[]) {
    get = { documents: [], total: 0, storageAvailable: true };
    await render(<DocumentsPanel objectType="deal" objectId={7} />);
    await until(() => host.querySelector('[data-testid="documents-dropzone"]') !== null && reads() > 0);
    const event = new Event("drop", { bubbles: true });
    Object.assign(event, { dataTransfer: { files: names.map((n) => file(n)) } });
    await act(async () => { host.querySelector('[data-testid="documents-dropzone"]')!.dispatchEvent(event); });
    await until(() => toast.mock.calls.length > 0);
    return toast.mock.calls.at(-1)![0] as { title: string; description: string; variant?: string };
  }

  it("are all sent, and named", async () => {
    refuse("none", 400, "");
    const said = await drop("deed.pdf", "psa.pdf", "title.pdf");
    expect(sent).toEqual(["deed.pdf", "psa.pdf", "title.pdf"]);
    expect(said).toMatchObject({ title: "3 documents added", description: "deed.pdf, psa.pdf, title.pdf are attached to this deal." });
    await until(() => reads() === 2);
  });

  it("one refused doesn't stop the others, and is named with its reason", async () => {
    refuse("photo.png", 400, "Only PDF files can be added.");
    const said = await drop("photo.png", "psa.pdf");
    expect(sent).toEqual(["photo.png", "psa.pdf"]);
    expect(said).toMatchObject({ title: "1 of 2 documents not saved", description: "photo.png: Only PDF files can be added. Attached: psa.pdf.", variant: "destructive" });
    await until(() => reads() === 2);
  });

  it("stop when storage stops, and the ones not sent are named", async () => {
    refuse("psa.pdf", 503, "Storage isn't answering.");
    const said = await drop("deed.pdf", "psa.pdf", "title.pdf");
    expect(sent).toEqual(["deed.pdf", "psa.pdf"]);
    expect(said).toMatchObject({ title: "2 of 3 documents not saved", description: "psa.pdf: Storage isn't answering. title.pdf: not sent. Attached: deed.pdf." });
  });

  it("one on its own is said as before", async () => {
    refuse("photo.png", 400, "Only PDF files can be added.");
    expect(await drop("photo.png")).toMatchObject({ title: "Document not saved", description: "Only PDF files can be added." });
    toast.mockClear();
    expect(await drop("deed.pdf")).toMatchObject({ title: "Document added", description: "deed.pdf is attached to this deal." });
  });
});

it("photos saved before an upload stopped are shown", async () => {
  get = { rehabId: "r1", total: 0, storageAvailable: true, groups: {} };
  post = () => ({ status: 503, body: { message: "1 of 2 photos were saved." } });
  await render(<RehabPhotoGallery rehabId="r1" />);
  await until(() => host.querySelector('input[type="file"]') !== null);
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file("a.jpg", "image/jpeg"), file("b.jpg", "image/jpeg")] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await until(() => toast.mock.calls.length > 0);
  expect(toast.mock.calls.at(-1)![0]).toMatchObject({ title: "Upload failed", description: "1 of 2 photos were saved." });
  await until(() => reads() === 2);
});

describe("how long an owner has held", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const biography = (tenure: Record<string, unknown>) => ({
    propertyId: 1, asOf: at, observationCount: 1, hasAnySeries: true,
    fields: [], assessedValue: null, taxStatus: null, taxDelinquency: null,
    owner: { field: "owner", series: [{ value: "Ann Lee", numeric: null, observedAt: at, source: "county", confidence: null }], firstSeen: at, lastConfirmed: at, sources: ["county"], hasTrend: false, trend: null },
    ownerTenure: { changeCount: 0, currentOwnerSince: at, medianYearsBetweenChanges: null, ...tenure },
  });
  it.each([
    [0, true, null],
    [3, true, "Held at least 3 yrs"],
    [0, false, "Held 0 yrs"],
    [6, false, "Held 6 yrs"],
  ])("%s years, counted from our first look: %s", async (years, tenureIsAtLeast, words) => {
    get = biography({ currentTenureYears: years, tenureIsAtLeast });
    await render(<ParcelBiography propertyId={1} />);
    await until(() => host.querySelector('[data-testid="biography-owner"]') !== null);
    const said = host.querySelector('[data-testid="biography-owner"]')!.textContent!;
    if (words) expect(said).toContain(words);
    else expect(said).not.toContain("Held");
  });
});
