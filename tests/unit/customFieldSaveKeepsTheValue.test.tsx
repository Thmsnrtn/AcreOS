// @vitest-environment jsdom
/**
 * Saving a custom field keeps the saved value on screen (2026-12-21).
 *
 * "Save" sent the value and, in the same breath, set the field's draft to an
 * empty string. The box went blank and the Save button came straight back, so
 * a save that worked looked like one that had wiped the field, and pressing
 * Save again really did store a blank. A failed save lost what was typed.
 *
 * The real editor is rendered; only `fetch` is stubbed, by a small server that
 * remembers what it was sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { CustomFieldValuesEditor } from "../../client/src/components/custom-fields";
import { queryClient } from "../../client/src/lib/queryClient";

const FIELD = 7;
let container: HTMLDivElement;
let root: Root;
let stored: string | null;
let posts: Array<string | null>;
let answer: () => Promise<void>;
let saveStatus: number;
let valuesStatus: number;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const box = () => container.querySelector<HTMLInputElement>(`[data-testid="input-custom-field-${FIELD}"]`)!;
const saveButton = () => container.querySelector<HTMLButtonElement>(`[data-testid="button-save-custom-field-${FIELD}"]`);

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  stored = "Gravel road";
  posts = [];
  answer = async () => {};
  saveStatus = 200;
  valuesStatus = 200;
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/custom-fields/definitions")) {
      return json([{ id: FIELD, fieldLabel: "Access", fieldType: "text", entityType: "lead", isRequired: false }]);
    }
    if (init?.method === "POST" && url.includes("/api/custom-fields/values")) {
      const { value } = JSON.parse(String(init.body)) as { value: string | null };
      posts.push(value);
      await answer();
      if (saveStatus !== 200) return json({ error: "INTERNAL", message: "Server error" }, saveStatus);
      stored = value;
      return json({ id: 1, definitionId: FIELD, entityId: 3, value });
    }
    if (url.includes("/api/custom-fields/values/")) {
      return valuesStatus === 200 ? json([{ id: 1, definitionId: FIELD, entityId: 3, value: stored }]) : json({}, valuesStatus);
    }
    return json({});
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><CustomFieldValuesEditor entityType="lead" entityId={3} /></QueryClientProvider>);
  });
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("saving a custom field", () => {
  it("keeps the saved value on screen, during and after the save, and the Save button goes", async () => {
    expect(box().value).toBe("Gravel road");
    let release!: () => void;
    answer = () => new Promise<void>((r) => { release = r; });
    await type("Paved road");
    await act(async () => saveButton()!.click());
    await settle();
    expect(box().value).toBe("Paved road"); // while it is on its way
    release();
    await settle();
    expect(posts).toEqual(["Paved road"]);
    expect(box().value).toBe("Paved road");
    expect(saveButton()).toBeNull();
  });

  it("shows the saved value even when re-reading the list afterwards fails", async () => {
    await type("Paved road");
    valuesStatus = 500;
    await act(async () => saveButton()!.click());
    await settle();
    expect(stored).toBe("Paved road");
    expect(box().value).toBe("Paved road");
    expect(saveButton()).toBeNull();
  });

  it("a failed save keeps what they typed, with Save still there", async () => {
    saveStatus = 500;
    await type("Paved road");
    await act(async () => saveButton()!.click());
    await settle();
    expect(stored).toBe("Gravel road");
    expect(box().value).toBe("Paved road");
    expect(saveButton()).not.toBeNull();
  });

  it("does not throw away what they typed while the save was on its way", async () => {
    let release!: () => void;
    answer = () => new Promise<void>((r) => { release = r; });
    await type("Paved road");
    await act(async () => saveButton()!.click());
    await settle();
    await type("Paved road, gated");
    release();
    await settle();
    expect(box().value).toBe("Paved road, gated");
    expect(saveButton()).not.toBeNull();
  });
});
