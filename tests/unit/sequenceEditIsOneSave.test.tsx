// @vitest-environment jsdom
/**
 * The Edit sequence dialog saves in one request that names each step already
 * there. It used to send a delete for every step and then add them all again,
 * and a due enrollment that met the empty sequence was marked completed.
 * The real SequencesContent over a stubbed fetch; the server's half is in
 * sequenceEditKeepsPlaces.realdb.test.ts.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../client/src/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn(), toasts: [], dismiss: vi.fn() }) }));

import { queryClient } from "../../client/src/lib/queryClient";
import { SequencesContent } from "../../client/src/components/sequences-content";

const SEQUENCE = { id: 1, name: "Follow up", description: "", isActive: true, enrollmentTrigger: "manual" };
const STEPS = [
  { id: 41, sequenceId: 1, stepNumber: 1, delayDays: 0, channel: "email", subject: "Hi", content: "One", conditionType: "always", conditionDays: null },
  { id: 42, sequenceId: 1, stepNumber: 2, delayDays: 3, channel: "sms", subject: null, content: "Two", conditionType: "no_response", conditionDays: 5 },
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let writes: Array<{ method: string; url: string; body: unknown }>;
let keys: Array<string | null>;
let answer: () => Response;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  writes = [];
  keys = [];
  answer = () => json({ ...SEQUENCE });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      keys.push(new Headers(init?.headers).get("Idempotency-Key"));
      return answer();
    }
    if (url === "/api/sequences") return json([SEQUENCE]);
    if (url === "/api/sequences/1") return json({ ...SEQUENCE, steps: STEPS });
    if (url === "/api/me/permissions") return json({ role: "owner", permissions: { canCreateCampaign: true, canDeleteCampaign: true } });
    return json([]);
  });
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
async function until(ok: () => boolean) {
  const end = Date.now() + 10_000;
  while (!ok() && Date.now() < end) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(ok(), document.body.textContent ?? "").toBe(true);
}
const click = (id: string) => act(async () => el(id)!.click());
const type = (id: string, value: string) => act(async () => {
  const box = el<HTMLTextAreaElement>(id)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
async function openEdit() {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><SequencesContent /></QueryClientProvider>));
  await until(() => el("button-edit-sequence-1") !== null);
  await click("button-edit-sequence-1");
  await until(() => el("textarea-content-1") !== null);
}

it("taking a step out waits for the save too", async () => {
  await openEdit();
  await click("button-delete-step-0");
  expect(el("textarea-content-1")).toBeNull();
  expect(el("textarea-content-0")).not.toBeNull();
  expect(writes).toEqual([]);
});

it("an edit is one PUT carrying every step, with the id of each one that was already saved", async () => {
  await openEdit();
  await type("textarea-content-1", "Two, better");
  await click("button-add-step");
  await type("textarea-content-2", "Three");
  // Adding a step only adds a card. It used to submit the form around it, which
  // saved an empty step and closed the dialog.
  expect(writes).toEqual([]);
  await click("button-save-sequence");
  await until(() => writes.length > 0 && el("textarea-content-1") === null);
  expect(writes).toEqual([{
    method: "PUT", url: "/api/sequences/1",
    body: {
      name: "Follow up", description: "", enrollmentTrigger: "manual", isActive: true,
      steps: [
        { id: 41, delayDays: 0, channel: "email", subject: "Hi", content: "One", conditionType: "always", conditionDays: null },
        { id: 42, delayDays: 3, channel: "sms", subject: null, content: "Two, better", conditionType: "no_response", conditionDays: 5 },
        { delayDays: 3, channel: "email", subject: null, content: "Three", conditionType: "always", conditionDays: null },
      ],
    },
  }]);
});

// 2026-12-31: creating one was a request and then one more per step, so a
// failure part-way left a short sequence, already on, and a retry made another.
it("a new sequence is one POST carrying every step, and trying again is the same request", async () => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><SequencesContent /></QueryClientProvider>));
  await until(() => el("button-create-sequence") !== null);
  await click("button-create-sequence");
  await until(() => el("input-sequence-name") !== null);
  await type("input-sequence-name", "Welcome");
  await click("button-add-first-step");
  await type("textarea-content-0", "One");
  await click("button-add-step");
  await type("textarea-content-1", "Two");
  answer = () => json({ error: "INTERNAL", message: "down" }, 500);
  await click("button-save-sequence");
  await until(() => writes.length === 1 && !el<HTMLButtonElement>("button-save-sequence")!.disabled);
  answer = () => json({ ...SEQUENCE }, 201);
  await click("button-save-sequence");
  await until(() => el("input-sequence-name") === null);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatchObject({ method: "POST", url: "/api/sequences", body: { name: "Welcome", steps: [{ content: "One" }, { content: "Two" }] } });
  expect(writes[1]).toEqual(writes[0]);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

// 2027-01-01: a read-only account may stop a sequence but not edit one, and the
// only switch was inside the editor, which sends the whole sequence.
it("Turn off on the card sends that one change and nothing else", async () => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><SequencesContent /></QueryClientProvider>));
  await until(() => el<HTMLButtonElement>("button-turn-off-sequence-1")?.disabled === false);
  await click("button-turn-off-sequence-1");
  await until(() => writes.length > 0);
  expect(writes).toEqual([{ method: "PUT", url: "/api/sequences/1", body: { isActive: false } }]);
});
