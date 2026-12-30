// @vitest-environment jsdom
/**
 * A photo taken in Drive Mode is on the lead's page, on the phone and on the
 * desktop. Drive Mode said "Saved to the lead" and no page showed it. It also
 * sent the place it was taken in two fields the server never read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast }));
vi.mock("@/components/property-map-lazy", () => ({ SinglePropertyMap: () => <div /> }));

import { LeadPhotos } from "../../client/src/components/leads/LeadPhotos";
import { DriveMode } from "../../client/src/components/mobile/DriveMode";
import { queryClient } from "../../client/src/lib/queryClient";

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply> = {};
const sent: Array<{ key: string; body: BodyInit | null | undefined }> = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  replies = {};
  sent.length = 0;
  toast.mockReset();
  queryClient.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input).split("?")[0]}`;
    sent.push({ key, body: init?.body });
    const r = replies[key];
    return new Response(JSON.stringify(r?.body ?? {}), { status: r?.status ?? 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (el: React.ReactElement) => act(async () => root.render(<QueryClientProvider client={queryClient}>{el}</QueryClientProvider>));
const settle = async (until: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(until(), document.body.textContent ?? "").toBe(true);
};
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("a lead's photos", () => {
  it("shows each one, and says when a record has no picture behind it", async () => {
    replies["GET /api/leads/7/photos"] = { body: { photos: [
      { id: 1, caption: "Back fence", createdAt: "2026-12-20T12:00:00Z", imageUrl: "https://signed.example/1" },
      { id: 2, caption: null, createdAt: "2026-12-20T12:00:00Z", imageUrl: null },
    ] } };
    await render(<LeadPhotos leadId={7} />);
    await settle(() => !!byId("lead-photos"));
    const img = container.querySelector("img")!;
    expect([img.getAttribute("src"), img.getAttribute("alt")]).toEqual(["https://signed.example/1", "Back fence"]);
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.textContent).toContain("Image not kept");
  });

  it("shows nothing for none, and an error as an error", async () => {
    replies["GET /api/leads/7/photos"] = { body: { photos: [] } };
    await render(<LeadPhotos leadId={7} />);
    await settle(() => sent.length > 0);
    expect(container.textContent).toBe("");
    replies["GET /api/leads/8/photos"] = { status: 500, body: { message: "x" } };
    await render(<LeadPhotos leadId={8} />);
    await settle(() => !!byId("lead-photos-error"), 15_000);
  }, 20_000);

  it("is on both lead pages", () => {
    for (const f of ["client/src/components/lead-detail-content.tsx", "client/src/components/mobile/MobileLeadDetail.tsx"]) {
      expect(stripComments(fs.readFileSync(path.resolve(__dirname, "../..", f), "utf8")), f).toContain("<LeadPhotos leadId={lead.id} />");
    }
  });
});

describe("Drive Mode", () => {
  it("sends where the photo was taken in the field the server reads, and refreshes that lead's photos", async () => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
      geolocation: {
        watchPosition: (ok: (p: unknown) => void) => { ok({ coords: { latitude: 30.25, longitude: -97.75, accuracy: 5 } }); return 1; },
        clearWatch: () => undefined,
      },
    }));
    replies["POST /api/field-scout/quick-add"] = { body: { leadId: 7, geocoded: false } };
    replies["POST /api/leads/7/photos"] = { body: { photos: [{ id: 1 }], deduped: [] } };
    queryClient.setQueryData(["/api/leads", "7", "photos"], { photos: [] });
    await render(<DriveMode />);
    await settle(() => !byId("drive-mode-save")!.hasAttribute("disabled"));
    await act(async () => byId("drive-mode-save")!.click());
    await settle(() => (byId("drive-mode-camera")!.textContent ?? "").includes("Attach photo to last save"));

    const input = byId("drive-mode-camera-input") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [new File(["x"], "image.jpg", { type: "image/jpeg" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle(() => toast.mock.calls.some(([t]) => t.title === "Photo attached"));

    const form = sent.find((s) => s.key === "POST /api/leads/7/photos")!.body as FormData;
    expect((form.get("photos") as File).name).toBe("image.jpg");
    expect(JSON.parse(String(form.get("metadata")))).toEqual([{ latitude: 30.25, longitude: -97.75 }]);
    expect(queryClient.getQueryState(["/api/leads", "7", "photos"])?.isInvalidated).toBe(true);
  });
});
