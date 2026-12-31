// @vitest-environment jsdom
/**
 * The workflow builder, rendered for real.
 *  - It opens on the workflow that was clicked, and blank for a new one.
 *  - A save that fails leaves what was typed.
 *  - Every {{name}} it shows is one the chosen trigger can fill in: the names
 *    are read off the screen and filled from each trigger's real event.
 *  - Pax skills come from the server's list, never from a list of its own.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
Element.prototype.scrollIntoView = () => undefined;
Element.prototype.hasPointerCapture = () => false;

const H = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("wouter", () => ({
  useRoute: () => [false, null],
  useLocation: () => ["/workflows", () => undefined],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
}));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useUserPermissions: () => ({ isError: false, data: { permissions: { canCreateCampaign: true } } }),
}));
vi.mock("../../client/src/lib/queryClient", async (original) => ({
  ...(await original<typeof import("../../client/src/lib/queryClient")>()),
  apiRequest: H.apiRequest,
}));
// The event builders below live in server files; no database is touched.
vi.mock("../../server/db", () => ({ db: {}, pool: {}, withTransaction: vi.fn() }));
vi.mock("../../server/storage", () => ({ storage: {} }));

import WorkflowsPage from "../../client/src/pages/workflows";
import { getTableColumns } from "drizzle-orm";
import { leads } from "../../shared/schema";
import { fillTemplate, templateValues, workflowFieldsFor } from "../../shared/workflows/workflowFields";
import { workflowSkillOptions } from "../../server/services/workflowSkills";
import { buildDealEventData } from "../../server/services/dealEvents";
import { buildPropertyEventData } from "../../server/services/propertyEvents";

const wf = (id: number, name: string, over: Record<string, unknown> = {}) => ({
  id,
  organizationId: 1,
  name,
  description: `about ${name}`,
  trigger: { event: "lead.created" },
  actions: [{ id: `s${id}`, type: "create_task", config: { title: `task of ${name}` } }],
  isActive: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  latestRun: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const must = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = q<T>(id);
  if (!el) throw new Error(`${id} is not on the screen`);
  return el;
};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const click = async (id: string) => {
  await act(async () => { must(id).click(); });
  await settle();
};
const type = (id: string, value: string) =>
  act(async () => {
    const el = must<HTMLInputElement>(id);
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const choicesOf = async (id: string) => {
  await act(async () => { must(id).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await settle();
  const names = [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  await act(async () => { document.querySelector('[role="listbox"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
  return names;
};

async function open(workflows: unknown[], skills: unknown = workflowSkillOptions()) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        queryFn: async ({ queryKey }) => {
          if (queryKey[0] === "/api/workflows") return workflows;
          if (queryKey[0] === "/api/workflows/trigger-types") {
            if (skills instanceof Error) throw skills;
            return { triggers: [], actions: [], skills };
          }
          return [];
        },
      },
    },
  });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(WorkflowsPage)));
  });
  await settle();
}

beforeEach(() => {
  H.apiRequest.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const nameShown = () => must<HTMLInputElement>("input-workflow-name").value;

describe("what the builder opens on", () => {
  it("the workflow that was clicked, then another, then blank for a new one", async () => {
    await open([wf(1, "One"), wf(2, "Two")]);
    await click("card-workflow-1");
    expect(must("text-builder-title").textContent).toBe("Edit Workflow");
    expect(nameShown()).toBe("One");
    expect(must<HTMLTextAreaElement>("textarea-workflow-description").value).toBe("about One");
    await click("action-header-s1");
    expect(must<HTMLInputElement>("input-task-title-s1").value).toBe("task of One");
    await type("input-workflow-name", "typed and left");
    await click("button-cancel");

    await click("card-workflow-2");
    expect(nameShown()).toBe("Two");
    expect(q("action-header-s1")).toBeNull();
    expect(q("action-header-s2")).not.toBeNull();
    await click("button-cancel");

    // The same one twice running: what was typed and abandoned is not kept.
    await click("card-workflow-1");
    await type("input-workflow-name", "typed and left");
    await click("button-cancel");
    await click("card-workflow-1");
    expect(nameShown()).toBe("One");
    await click("button-cancel");

    for (const _ of [1, 2]) {
      await click("button-create-workflow");
      expect(must("text-builder-title").textContent).toBe("Create Workflow");
      expect(nameShown()).toBe("");
      expect(document.querySelector('[data-testid^="action-header-"]')).toBeNull();
      await type("input-workflow-name", "a new one, abandoned");
      await click("button-cancel");
    }
  });

  it("a new workflow after a saved one starts blank", async () => {
    H.apiRequest.mockResolvedValue({ json: async () => wf(1, "One") });
    await open([wf(1, "One")]);
    await click("card-workflow-1");
    await click("button-save-workflow");
    expect(q("dialog-workflow-builder")).toBeNull();
    await click("button-create-workflow");
    expect(nameShown()).toBe("");
  });

  it("a failed save keeps the form open with what was typed; the retry saves to the same workflow", async () => {
    H.apiRequest.mockRejectedValueOnce(new Error("503")).mockResolvedValue({ json: async () => wf(1, "One") });
    await open([wf(1, "One"), wf(2, "Two")]);
    await click("card-workflow-1");
    await type("input-workflow-name", "One, renamed");
    await click("button-save-workflow");
    expect(nameShown()).toBe("One, renamed");
    await click("button-save-workflow");
    expect(H.apiRequest.mock.calls.map((c) => [c[0], c[1], c[2].name])).toEqual([
      ["PUT", "/api/workflows/1", "One, renamed"],
      ["PUT", "/api/workflows/1", "One, renamed"],
    ]);
    expect(q("dialog-workflow-builder")).toBeNull();
  });

  it("a save that lands after another workflow was opened leaves that one open", async () => {
    let land = (_: unknown) => {};
    H.apiRequest.mockReturnValueOnce(new Promise((r) => { land = r; }));
    await open([wf(1, "One"), wf(2, "Two")]);
    await click("card-workflow-1");
    await click("button-save-workflow");
    await click("button-cancel");
    await click("card-workflow-2");
    await act(async () => { land({ json: async () => wf(1, "One") }); });
    await settle();
    expect(nameShown()).toBe("Two");
  });

  it("says what an edit does to runs already waiting, only for a workflow that is on", async () => {
    await open([wf(1, "One"), wf(2, "Two", { isActive: false })]);
    await click("card-workflow-1");
    expect(must("text-waiting-runs-note").textContent).toContain("already waiting finishes with the steps it started with");
    await click("button-cancel");
    await click("card-workflow-2");
    expect(q("text-waiting-runs-note")).toBeNull();
  });
});

describe("the names it suggests", () => {
  const lead = Object.fromEntries(Object.keys(getTableColumns(leads)).map((k) => [k, `lead ${k}`]));
  const property = buildPropertyEventData({ id: 3, address: "1 Oak St", county: "Travis", state: "TX", status: "owned" } as Parameters<typeof buildPropertyEventData>[0]);
  const deal = buildDealEventData({ id: 4, status: "offer_sent", offerAmount: "9000" } as Parameters<typeof buildDealEventData>[0]);
  /** The facts every sender of each trigger shares (workflowEngineTemplates.test.ts pins the payment ones). */
  const EVENTS: Record<string, { entityType: string; data: Record<string, unknown> }> = {
    "lead.created": { entityType: "lead", data: lead },
    "lead.updated": { entityType: "lead", data: lead },
    "lead.status_changed": { entityType: "lead", data: lead },
    "property.created": { entityType: "property", data: property },
    "property.updated": { entityType: "property", data: property },
    "property.status_changed": { entityType: "property", data: property },
    "deal.created": { entityType: "deal", data: deal },
    "deal.updated": { entityType: "deal", data: deal },
    "deal.stage_changed": { entityType: "deal", data: deal },
    "payment.received": { entityType: "payment", data: { amount: 800 } },
    "payment.missed": { entityType: "payment", data: { source: "x", noteId: 5, daysLate: 3 } },
  };
  const STEPS = ["send_email", "create_task", "send_notification", "update_record"];

  it("the triggers checked here are exactly the ones the builder offers", async () => {
    await open([]);
    await click("button-create-workflow");
    expect(await choicesOf("select-trigger-event")).toHaveLength(Object.keys(EVENTS).length);
  });

  it.each(Object.keys(EVENTS))("%s: every name on the screen fills in", async (event) => {
    await open([wf(1, "One", { trigger: { event }, actions: STEPS.map((t) => ({ id: t, type: t, config: {} })) })]);
    await click("card-workflow-1");
    const shown = new Set<string>();
    for (const step of STEPS) {
      await click(`action-header-${step}`);
      const dialog = must("dialog-workflow-builder");
      const words = [dialog.textContent ?? "", ...[...dialog.querySelectorAll("[placeholder]")].map((e) => e.getAttribute("placeholder") ?? "")];
      for (const m of words.join("\n").matchAll(/\{\{[^{}]*\}\}/g)) shown.add(m[0]);
    }
    expect([...shown].map((n) => n.slice(2, -2))).toEqual(expect.arrayContaining([...workflowFieldsFor(event)]));
    expect(shown.size).toBeGreaterThan(0);
    const { entityType, data } = EVENTS[event];
    for (const name of shown) {
      const { text, missing } = fillTemplate(name, templateValues({ entityType, entityId: 9, data }, { ...data }));
      expect(missing, `${name} on ${event}`).toEqual([]);
      expect(text, `${name} on ${event}`).not.toBe("");
    }
  });

  it("with no trigger chosen it shows no names, and says to choose one", async () => {
    await open([]);
    await click("button-create-workflow");
    for (const step of ["send_email", "create_task", "send_notification"]) {
      await click(`button-add-action-${step}`);
      expect(must("dialog-workflow-builder").innerHTML, step).not.toContain("{{");
      expect(must("text-field-hint").textContent).toContain("Choose a trigger");
    }
  });
});

describe("Pax skills in the builder", () => {
  const skillStep = (skillId: string, event = "lead.created") =>
    wf(1, "One", { trigger: { event }, actions: [{ id: "k", type: "run_agent_skill", config: { skillId } }] });

  it.each([["lead.created", "lead"], ["property.created", "property"], ["deal.created", "deal"]])("%s offers exactly the registered skills that run on a %s", async (event, record) => {
    await open([skillStep("", event)]);
    await click("card-workflow-1");
    await click("action-header-k");
    const expected = workflowSkillOptions().filter((o) => (o.records as string[]).includes(record)).map((o) => o.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(await choicesOf("select-skill-k")).toEqual(expected);
    expect(q("button-add-action-run_agent_skill")).not.toBeNull();
  });

  it("no skill is offered where none can run, and an existing step still opens", async () => {
    await open([skillStep("scoreLead", "payment.received")]);
    await click("card-workflow-1");
    expect(q("button-add-action-run_agent_skill")).toBeNull();
    expect(q("button-add-action-send_email")).not.toBeNull();
    await click("action-header-k");
    expect(must("text-skill-problem-k").textContent).toContain("this trigger is about a payment");
  });

  it("an older step naming a skill that was never real opens and says so; an old spelling of a real one does not", async () => {
    await open([skillStep("analyze_lead"), { ...skillStep("score_lead"), id: 2 }]);
    await click("card-workflow-1");
    await click("action-header-k");
    expect(must("text-skill-problem-k").textContent).toContain('"analyze_lead" is not on the list');
    await click("button-cancel");
    await click("card-workflow-2");
    await click("action-header-k");
    expect(q("text-skill-problem-k")).toBeNull();
    expect(must("select-skill-k").textContent).toBe(workflowSkillOptions().find((o) => o.id === "scoreLead")!.name);
  });

  it("when the list does not load it says that, and calls no skill wrong", async () => {
    await open([skillStep("scoreLead")], new Error("offline"));
    await click("card-workflow-1");
    await click("action-header-k");
    expect(q("text-skills-failed-k")).not.toBeNull();
    expect(q("text-skill-problem-k")).toBeNull();
  });
});

it("typing the new value first does not invent a field name", async () => {
  H.apiRequest.mockResolvedValue({ json: async () => ({}) });
  await open([wf(1, "One", { actions: [{ id: "u", type: "update_record", config: { entityType: "lead" } }] })]);
  await click("card-workflow-1");
  await click("action-header-u");
  await type("input-record-value-u", "qualified");
  expect(must<HTMLInputElement>("input-record-field-u").value).toBe("");
  await type("input-record-field-u", "status");
  await click("button-save-workflow");
  expect(H.apiRequest.mock.calls[0][2].actions[0].config.updates).toEqual({ status: "qualified" });
  });
