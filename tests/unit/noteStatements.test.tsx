// @vitest-environment jsdom
/** A note's own page says whether each monthly statement was emailed, and why not. */
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { NoteStatements } from "../../client/src/components/notes/NoteStatements";
import { PERIODIC_STATEMENT_DELIVERY_STATUSES } from "../../shared/schema/reg-z";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

async function shown(answer: () => Promise<unknown>): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: answer } } });
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root!.render(React.createElement(QueryClientProvider, { client }, React.createElement(NoteStatements, { noteId: 7 })));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return container.textContent ?? "";
}
const row = (deliveryStatus: string, emailedAt: string | null = null) => ({
  id: deliveryStatus, cycleStart: "2026-12-01", dueDate: "2027-01-15", amountDueCents: 80_000, deliveryStatus, emailedAt,
});

afterEach(() => act(() => root?.unmount()));

describe("monthly statements on the note page", () => {
  it("names the month, the amount, the day it is due and that it was emailed", async () => {
    const text = await shown(async () => ({ statements: [row("sent", "2027-01-02T15:00:00Z")] }));
    expect(text).toContain("Dec 2026");
    expect(text).toContain("$800.00 due January 15, 2027");
    expect(text).toMatch(/Emailed Jan 2, 2027/);
  });

  it("has plain words for every way it can have gone", async () => {
    for (const status of PERIODIC_STATEMENT_DELIVERY_STATUSES) {
      const text = await shown(async () => ({ statements: [row(status)] }));
      expect(text, status).toMatch(/Dec 2026(Emailed|Not emailed|May not have arrived)/);
      expect(text, status).not.toMatch(/_|undefined/);
      act(() => root?.unmount());
      root = null;
    }
  });

  it("says so when there are none, and when they could not be read", async () => {
    expect(await shown(async () => ({ statements: [] }))).toContain("No monthly statement has been made for this note.");
    act(() => root?.unmount());
    const broken = await shown(async () => { throw new Error("down"); });
    expect(broken).toContain("The statements could not be loaded");
    expect(broken).not.toContain("No monthly statement");
  });
});
