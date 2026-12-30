// @vitest-environment jsdom
/**
 * The saved-views button names a view only while the list is filtered that way,
 * and a default view filters the list when the list opens (2026-12-21).
 *
 * The button used to show the last view picked on this browser, or the default
 * view's name, over a list nothing had filtered: "Hot leads" above every lead.
 *
 * The real selector is rendered inside a page that owns the filter, as Leads,
 * Deals and Properties do; only `fetch` is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";
import type { SavedView } from "../../shared/schema";
import { SavedViewsSelector } from "../../client/src/components/saved-views-selector";
import { queryClient } from "../../client/src/lib/queryClient";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

type Row = Pick<SavedView, "id" | "name" | "isDefault" | "isShared" | "createdBy" | "sortBy" | "sortOrder" | "filters"> & { mayChange?: boolean };
const view = (id: number, name: string, stage: string | null, over: Partial<Row> = {}): Row => ({
  id, name, isDefault: false, isShared: false, createdBy: "me", sortBy: null, sortOrder: "desc",
  filters: stage ? [{ field: "stage", operator: "equals", value: stage }] : null, ...over,
});

let container: HTMLDivElement;
let root: Root;
let views: Row[];
let setStageFromTest: (s: string) => void;
let setShownFromTest: (s: boolean) => void;

function ListPage({ stageFromUrl }: { stageFromUrl: string }) {
  const [stage, setStage] = useState(stageFromUrl);
  const [shown, setShown] = useState(true);
  const openingFilterSettled = useRef(stageFromUrl !== "all");
  setStageFromTest = setStage;
  setShownFromTest = setShown;
  return (
    <div>
      <output data-testid="stage">{stage}</output>
      {shown && (
        <SavedViewsSelector
          entityType="lead"
          currentFilters={{ stage }}
          openingFilterSettled={openingFilterSettled}
          onApplyView={(v) => setStage(String(v.filters?.find((f) => f.field === "stage")?.value ?? "all"))}
        />
      )}
    </div>
  );
}

const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const button = () => container.querySelector('[data-testid="button-saved-views"]')!.textContent;
const stage = () => container.querySelector('[data-testid="stage"]')!.textContent;
async function open(stageFromUrl = "all") {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><ListPage stageFromUrl={stageFromUrl} /></QueryClientProvider>);
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  queryClient.clear();
  views = [];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(views), { status: 200, headers: { "Content-Type": "application/json" } })));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("saved views on a list", () => {
  it.each([[true, true], [false, false]])("the server says they may change it: %s. Delete is offered: %s", async (mayChange, offered) => {
    views = [view(1, "Hot leads", "hot", { isShared: true, createdBy: "ana", mayChange })];
    localStorage.setItem("savedView:lead", "1");
    await open();
    const actions = container.querySelector('[data-testid="button-view-actions"]')!;
    await act(async () => {
      actions.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(document.querySelector('[data-testid="button-set-default-view"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="button-delete-view"]') !== null).toBe(offered);
  });

  it("a view remembered from last time is not named over an unfiltered list", async () => {
    views = [view(1, "Hot leads", "hot")];
    localStorage.setItem("savedView:lead", "1");
    await open();
    expect(stage()).toBe("all");
    expect(button()).toBe("All");
  });

  it("the default view filters the list on open, and is then named", async () => {
    views = [view(1, "Hot leads", "hot", { isDefault: true })];
    await open();
    expect(stage()).toBe("hot");
    expect(button()).toBe("Hot leads");
  });

  it("once they change the filter the view is no longer named, and the default does not come back", async () => {
    views = [view(1, "Hot leads", "hot", { isDefault: true })];
    await open();
    await act(async () => setStageFromTest("warm"));
    expect(button()).toBe("Saved views");
    await act(async () => setStageFromTest("all"));
    // The Properties list takes the selector away while a page loads.
    await act(async () => setShownFromTest(false));
    await act(async () => setShownFromTest(true));
    await settle();
    expect(stage()).toBe("all");
    expect(button()).toBe("All");
  });

  it("a link that already filters the list keeps its own filter", async () => {
    views = [view(1, "Hot leads", "hot", { isDefault: true })];
    await open("warm");
    expect(stage()).toBe("warm");
    expect(button()).toBe("Saved views");
  });

  it("a default whose filter this list cannot apply is not named", async () => {
    views = [view(1, "Old view", null, { isDefault: true, filters: [{ field: "county", operator: "equals", value: "Mohave" }] })];
    await open();
    expect(stage()).toBe("all");
    expect(button()).toBe("All");
  });

  it("their own default wins over the team's", async () => {
    views = [view(1, "A team view", "warm", { isDefault: true, isShared: true, createdBy: "them" }), view(2, "Mine", "hot", { isDefault: true })];
    await open();
    expect(stage()).toBe("hot");
    expect(button()).toBe("Mine");
  });

  it("every page that shows saved views settles its opening filter from the link that opened it", () => {
    const pages = path.resolve(__dirname, "../../client/src/pages");
    const starts: Record<string, string> = {
      "leads.tsx": 'useRef(stageFromUrl !== "all" || queryFromUrl !== "" || assigneeFromUrl !== "all")',
      "deals.tsx": 'useRef(urlParams.has("type"))',
      // The properties list reads no status from its link.
      "properties.tsx": "useRef(false)",
    };
    const users = fs.readdirSync(pages).filter((f) => f.endsWith(".tsx") && stripComments(fs.readFileSync(path.join(pages, f), "utf8")).includes("<SavedViewsSelector"));
    expect(users.sort()).toEqual(Object.keys(starts).sort());
    for (const [file, start] of Object.entries(starts)) {
      expect(stripComments(fs.readFileSync(path.join(pages, file), "utf8")), file).toContain(`const openingFilterSettled = ${start}`);
    }
  });
});
