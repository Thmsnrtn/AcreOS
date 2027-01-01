// @vitest-environment jsdom
/**
 * Settings → Pax page — the client half of AUTONOMY_SPEC.md §3a (wave 1 D).
 *
 * WHAT THIS PROVES, and how each claim is falsified:
 *
 *   1. "What Pause stops" is rendered FROM `UNATTENDED_PATHS` — not from a
 *      list typed on the page. The registry is mocked with one extra
 *      member (`probe_registry_row`); the page must render it. An inline
 *      list, however faithful a copy, cannot. (Probe: type the list inline.)
 *   2. The stance labels and sentences come from the glossary: the rendered
 *      text equals `PAX_STANCE_COPY`, AND the page source carries no inline
 *      literal of either label. (Probe: type "Ask before sending" inline.)
 *   3. True zeros render as zeros — every "right now" / "runs on its own"
 *      number is printed as `0`, never hidden or dashed. (Probe: `n || "—"`.)
 *   4. A member (canChangeStance:false) reads "Ask an owner to change this"
 *      and the stance control + org switches are disabled. (Probe: drop the
 *      gating.)
 *   5. Pause asks only "until when" and POSTs the chosen key; a paused org
 *      shows the glossary status line with the holder's name; a refused
 *      controls read renders an error with retry and NO stance.
 *   6. Scheduled-prompt skips render neutral, never "Error"; the row's
 *      Pause PATCHes the real route (the old tab POSTed a /toggle that did
 *      not exist).
 *   7. Source contracts for the deletions this agent owns, and the two
 *      cadences the page prints are pinned to the job roster.
 *
 * No @testing-library (not in devDeps) — react-dom/client + act, the
 * statementsPanel / privacyRights pattern. Mock boundary: `apiRequest`,
 * `useToast`, `PageShell`, and the registry module for the probe row.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const PAGE_REL = "client/src/pages/settings/pax-controls.tsx";
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ── Mocks (hoisted; consts below are only read when the factories run) ────

/** Injected into the registry: the page must render it or it is not reading the registry. */
const PROBE_PATH = {
  id: "probe_registry_row",
  label: "Probe row from the registry",
  file: "server/probe.ts",
  fn: "probe",
  stance: { ask_before_sending: "runs", ask_before_everything: "runs" },
  whilePaused: "held until the pause lifts",
  pauseStops: true,
  pausedReason: "probe",
  switch: null,
  customerVisible: true,
};

vi.mock("@shared/pax-controls", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../shared/pax-controls")>();
  return { ...mod, UNATTENDED_PATHS: [...mod.UNATTENDED_PATHS, PROBE_PATH] };
});

vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "page-shell-stub" }, children),
}));

const toasts: Array<{ title?: string; description?: string; variant?: string }> = [];
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: (t: { title?: string; description?: string; variant?: string }) => { toasts.push(t); } }),
}));

const apiRequest = vi.fn();
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient: QC } = await import("@tanstack/react-query");
  return {
    apiRequest,
    queryClient: new QC({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
  };
});

const { PaxControls } = await import("../../client/src/pages/settings/pax-controls");
const { queryClient } = await import("../../client/src/lib/queryClient");
const { UNATTENDED_PATHS, OFFERED_STANCES } = await import("../../shared/pax-controls");
const { PAX_STANCE_COPY, PAX_PAUSE_COPY, PAX_PAGE_COPY, PAX_FIXED_RULES, PAX_LABELS, PAX_MY_SITES_COPY } = await import(
  "../../shared/pax-glossary"
);

// ── Fixtures ───────────────────────────────────────────────────────────────

type Controls = Record<string, unknown>;

function controls(overrides: Record<string, unknown> = {}): Controls {
  return {
    paused: false,
    pausedUntil: null,
    pausedBy: null,
    checkFailed: false,
    stance: "ask_before_sending",
    canChangeStance: true,
    canResume: true,
    switches: { leadScoring: true, borrowerReminders: true, inboxDrafts: true },
    rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
    rightNow: { waiting: 0, changedTodayOnItsOwn: 0, rulesRunning: { workflows: 0, sequences: 0, scheduledPrompts: 0 } },
    runsOnItsOwn: {
      workflows: { active: 0, live: 0, lastRanAt: null },
      sequences: { activeEnrollments: 0, lastSendAt: null },
      scheduledPrompts: [],
      leadScoring: { lastRanAt: null, rescoredToday: 0 },
      borrowerReminders: { waiting: 0 },
      fixedRules: { emailsUsedToday: 0, emailLimit: 50, textsUsedToday: 0, textLimit: 20 },
    },
    timezone: "America/Chicago",
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Route the mock by (method, url). Each call gets a FRESH Response (bodies are one-shot). */
function serve(current: () => Controls, extra?: (method: string, url: string, body?: unknown) => Response | undefined) {
  apiRequest.mockImplementation(async (method: string, url: string, body?: unknown) => {
    const handled = extra?.(method, url, body);
    if (handled) return handled;
    if (method === "GET" && url === "/api/pax/controls") return json(current());
    if (method === "GET" && url.startsWith("/api/pax/receipts")) return json({ items: [], nextCursor: null });
    if (method === "GET" && url === "/api/byok") return json({ channels: [] });
    if (method === "GET" && url === "/api/mailbox") return json({ mailboxes: [] });
    throw new Error(`unexpected ${method} ${url}`);
  });
}

// ── Harness ────────────────────────────────────────────────────────────────

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(PaxControls)));
  });
  await flush();
}

const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
const qq = (sel: string) => Array.from(container.querySelectorAll(sel)) as HTMLElement[];
const text = (sel: string) => q(sel)?.textContent ?? "";

async function click(el: HTMLElement | null) {
  expect(el, "element to click").not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await flush();
}

// BD-6: the page's long copy arrives by fetch from the static asset
// /pax-glossary.json. The stub serves the committed asset verbatim — the
// same bytes production serves — so the rendered-text assertions below
// still judge the real glossary strings.
const GLOSSARY_JSON = fs.readFileSync(path.join(ROOT, "shared/pax-glossary.json"), "utf8");

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: unknown) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    if (url === "/pax-glossary.json") {
      return new Response(GLOSSARY_JSON, { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  toasts.length = 0;
  apiRequest.mockReset();
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

// ── 1. What Pause stops — from the registry ────────────────────────────────

describe("what Pause stops is rendered from UNATTENDED_PATHS", () => {
  it("renders the probe row the test injected into the registry", async () => {
    serve(() => controls());
    await mount();
    const probe = q('[data-testid="pause-stops-probe_registry_row"]');
    expect(probe, "the page did not render the injected registry row — it is not reading UNATTENDED_PATHS").not.toBeNull();
    expect(probe!.textContent).toContain(PROBE_PATH.label);
    expect(probe!.textContent).toContain(PROBE_PATH.whilePaused);
  });

  it("renders every customer-visible member (stops vs keeps) and none of the hidden ones", async () => {
    serve(() => controls());
    await mount();
    let stops = 0;
    let keeps = 0;
    for (const p of UNATTENDED_PATHS) {
      const stopEl = q(`[data-testid="pause-stops-${p.id}"]`);
      const keepEl = q(`[data-testid="pause-keeps-${p.id}"]`);
      if (!p.customerVisible) {
        expect(stopEl, `${p.id} is founder-only and must not render`).toBeNull();
        expect(keepEl, `${p.id} is founder-only and must not render`).toBeNull();
        continue;
      }
      if (p.pauseStops) {
        expect(stopEl, `${p.id} should be under "what Pause stops"`).not.toBeNull();
        expect(keepEl).toBeNull();
        stops += 1;
      } else {
        expect(keepEl, `${p.id} should be under "what it does not stop"`).not.toBeNull();
        expect(stopEl).toBeNull();
        keeps += 1;
      }
    }
    // Vacuity: both lists are non-empty in the real registry.
    expect(stops).toBeGreaterThanOrEqual(5);
    expect(keeps).toBeGreaterThanOrEqual(2);
    expect(text('[data-testid="pax-pause-still-works"]')).toBe(PAX_PAUSE_COPY.stillWorks);
  });

  it("the page source imports the registry and types no path list of its own", () => {
    const src = read(PAGE_REL);
    expect(src).toContain('from "@shared/pax-controls"');
    expect(src).toMatch(/UNATTENDED_PATHS\.filter\(/);
    // A hand-typed copy of the registry would carry its labels as literals.
    for (const p of UNATTENDED_PATHS) {
      if (p.id === PROBE_PATH.id) continue;
      expect(src, `"${p.label}" is typed inline on the page`).not.toContain(`"${p.label}"`);
    }
  });
});

// ── 2. Stance labels from the glossary ─────────────────────────────────────

describe("stance labels and sentences come from the glossary", () => {
  it("renders exactly the offered stances with their glossary labels", async () => {
    serve(() => controls());
    await mount();
    const options = qq('[data-testid^="stance-option-"]');
    expect(options.map((o) => o.getAttribute("data-testid"))).toEqual(
      OFFERED_STANCES.map((s) => `stance-option-${s}`),
    );
    for (const s of OFFERED_STANCES) {
      expect(text(`[data-testid="stance-option-${s}"]`)).toBe(PAX_STANCE_COPY[s].label);
    }
    expect(text('[data-testid="pax-stance-sentence"]')).toBe(PAX_STANCE_COPY.ask_before_sending.sentence);
    expect(text('[data-testid="pax-status-line"]')).toBe(`${PAX_LABELS.active} · ${PAX_STANCE_COPY.ask_before_sending.label}`);
    expect(text('[data-testid="pax-fixed-rule"]')).toBe(PAX_LABELS.fixedRule);
  });

  it("the page source carries no inline stance label — only the glossary import", () => {
    const src = read(PAGE_REL);
    expect(src).toContain('from "@/lib/pax-glossary"');
    expect(src).not.toContain('from "@shared/pax-glossary"');
    for (const s of OFFERED_STANCES) {
      const label = PAX_STANCE_COPY[s].label;
      for (const quoted of [`"${label}"`, `'${label}'`, `\`${label}\``, `>${label}<`]) {
        expect(src, `stance label ${quoted} is typed inline`).not.toContain(quoted);
      }
      expect(src).not.toContain(`"${PAX_STANCE_COPY[s].sentence}"`);
    }
  });
});

// ── 3. True zeros ──────────────────────────────────────────────────────────

describe("true zeros render as zeros", () => {
  it("prints every zero from an all-zero controls object", async () => {
    serve(() => controls());
    await mount();
    expect(text('[data-testid="pax-right-now"]')).toContain(
      `${PAX_LABELS.queue}: 0 · Changed on its own today: 0 · Rules running: 0 workflows, 0 sequences, 0 scheduled prompts`,
    );
    expect(text('[data-testid="run-row-workflows-line"]')).toBe(`0 on · 0 live · ${PAX_PAGE_COPY.noRunsYet}`);
    expect(text('[data-testid="run-row-sequences-line"]')).toBe(`0 active enrollments · ${PAX_PAGE_COPY.noSendsYet}`);
    expect(text('[data-testid="run-row-lead-scoring-line"]')).toContain("0 rescored today");
    expect(text('[data-testid="run-row-borrower-reminders-line"]')).toContain("0 waiting");
    expect(text('[data-testid="run-row-fixed-rules-line"]')).toContain("0 of 50 emails and 0 of 20 texts used today");
    expect(text('[data-testid="link-pax-waiting"]')).toContain(`${PAX_LABELS.queue} (0)`);
    // Nothing on the page dashes a zero out.
    expect(text('[data-testid="pax-runs-card"]')).not.toContain("— ");
  });

  it("prints real counts and a relative last-run when rows exist", async () => {
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    serve(() =>
      controls({
        rightNow: { waiting: 3, changedTodayOnItsOwn: 12, rulesRunning: { workflows: 4, sequences: 2, scheduledPrompts: 1 } },
        runsOnItsOwn: {
          ...(controls().runsOnItsOwn as Record<string, unknown>),
          workflows: { active: 4, live: 3, lastRanAt: tenMinAgo },
          leadScoring: { lastRanAt: tenMinAgo, rescoredToday: 7 },
          borrowerReminders: { waiting: 2 },
          fixedRules: { emailsUsedToday: 5, emailLimit: 50, textsUsedToday: 1, textLimit: 20 },
        },
      }),
    );
    await mount();
    expect(text('[data-testid="pax-right-now"]')).toContain(
      `${PAX_LABELS.queue}: 3 · Changed on its own today: 12 · Rules running: 4 workflows, 2 sequences, 1 scheduled prompt`,
    );
    expect(text('[data-testid="run-row-workflows-line"]')).toBe(`4 on · 3 live · 1 ${PAX_LABELS.notYetLive.toLowerCase()} · last ran 10m ago`);
    expect(text('[data-testid="run-row-workflows"]')).toContain(PAX_LABELS.notYetLive);
    expect(text('[data-testid="run-row-lead-scoring-line"]')).toBe(
      `${PAX_FIXED_RULES.leadScoringCadence} · scores and stages leads · last ran 10m ago · 7 rescored today`,
    );
    expect(text('[data-testid="run-row-fixed-rules-line"]')).toContain("5 of 50 emails and 1 of 20 texts used today");
    expect(text('[data-testid="link-pax-waiting"]')).toContain(`${PAX_LABELS.queue} (3)`);
  });
});

// ── 4. Members are read-only ───────────────────────────────────────────────

describe("members read the stance; only an owner or admin changes it", () => {
  it("shows the read-only sentence and disables the stance control and the org switches", async () => {
    serve(() => controls({ canChangeStance: false }));
    await mount();
    expect(text('[data-testid="pax-stance-read-only"]')).toBe(PAX_PAGE_COPY.askAnOwner);
    for (const s of OFFERED_STANCES) {
      const btn = q(`[data-testid="stance-option-${s}"]`) as HTMLButtonElement | null;
      expect(btn, s).not.toBeNull();
      expect(btn!.disabled || btn!.getAttribute("data-disabled") !== null, `${s} should be disabled`).toBe(true);
    }
    for (const id of ["switch-lead-scoring", "switch-borrower-reminders", "switch-inbox-drafts"]) {
      const sw = q(`[data-testid="${id}"]`) as HTMLButtonElement | null;
      expect(sw, id).not.toBeNull();
      expect(sw!.disabled, `${id} should be disabled for a member`).toBe(true);
    }
    // Clicking a disabled option must not PATCH.
    await click(q('[data-testid="stance-option-ask_before_everything"]'));
    expect(apiRequest.mock.calls.filter(([m]) => m === "PATCH")).toHaveLength(0);
  });

  it("an owner's change PATCHes the stance and toasts the glossary consequence", async () => {
    let state = controls();
    serve(
      () => state,
      (method, url, body) => {
        if (method === "PATCH" && url === "/api/pax/controls") {
          state = controls({ stance: (body as { stance: string }).stance });
          return json(state);
        }
        return undefined;
      },
    );
    await mount();
    expect(q('[data-testid="pax-stance-read-only"]')).toBeNull();
    await click(q('[data-testid="stance-option-ask_before_everything"]'));
    const patches = apiRequest.mock.calls.filter(([m, u]) => m === "PATCH" && u === "/api/pax/controls");
    expect(patches).toHaveLength(1);
    expect(patches[0][2]).toEqual({ stance: "ask_before_everything" });
    expect(toasts.map((t) => t.title)).toContain(PAX_STANCE_COPY.ask_before_everything.toast);
    expect(text('[data-testid="pax-stance-sentence"]')).toBe(PAX_STANCE_COPY.ask_before_everything.sentence);
  });
});

// ── 5. Pause / paused / refused ────────────────────────────────────────────

describe("pause asks only until-when; paused and refused states are honest", () => {
  it("Pause Pax opens the until-when choice and POSTs the chosen key", async () => {
    let state = controls();
    const until = new Date(Date.now() + 20 * 3600_000).toISOString();
    serve(
      () => state,
      (method, url, body) => {
        if (method === "POST" && url === "/api/pax/pause") {
          state = controls({ paused: true, pausedUntil: until, pausedBy: { userId: "u1", name: "Maria" } });
          return json(state);
        }
        return undefined;
      },
    );
    await mount();
    expect(q('[data-testid="pax-pause-dialog"]')).toBeNull();
    await click(q('[data-testid="button-pax-pause"]'));
    const dialog = document.querySelector('[data-testid="pax-pause-dialog"]');
    expect(dialog, "the until-when dialog").not.toBeNull();
    const options = Array.from(dialog!.querySelectorAll('[data-testid^="button-pause-"]')).map((b) => b.getAttribute("data-testid"));
    expect(options).toEqual(["button-pause-tomorrow_8am", "button-pause-3d", "button-pause-30d"]);
    await click(dialog!.querySelector('[data-testid="button-pause-tomorrow_8am"]') as HTMLElement);
    const posts = apiRequest.mock.calls.filter(([m, u]) => m === "POST" && u === "/api/pax/pause");
    expect(posts).toHaveLength(1);
    expect(posts[0][2]).toMatchObject({ until: "tomorrow_8am" });
    expect(text('[data-testid="pax-status-line"]')).toBe(
      PAX_PAUSE_COPY.statusLine({ until: new Date(until), byName: "Maria", timeZone: "America/Chicago" }),
    );
    expect(toasts[0]?.title).toContain(PAX_LABELS.paused);
  });

  it("a paused org shows the glossary line with the holder, and Resume only for those who may", async () => {
    const until = new Date(Date.now() + 20 * 3600_000).toISOString();
    serve(() => controls({ paused: true, pausedUntil: until, pausedBy: { userId: "u2", name: "Maria" }, canResume: false }));
    await mount();
    const line = text('[data-testid="pax-status-line"]');
    expect(line).toBe(PAX_PAUSE_COPY.statusLine({ until: new Date(until), byName: "Maria", timeZone: "America/Chicago" }));
    expect(line).toContain("Maria");
    expect(q('[data-testid="button-pax-pause"]')).toBeNull();
    expect(q('[data-testid="button-pax-resume"]')).toBeNull();
    expect(text('[data-testid="pax-resume-not-yours"]')).toBe(PAX_PAGE_COPY.resumeNotYours);
    // A 20-hour pause is not the 30-day lift — no "resumes by itself" line.
    expect(q('[data-testid="pax-resumes-by-itself"]')).toBeNull();
  });

  it("the 30-day pause says it lifts by itself, and Resume POSTs for someone who may", async () => {
    const until = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
    let state = controls({ paused: true, pausedUntil: until, pausedBy: { userId: "u1", name: "Dana" }, canResume: true });
    serve(
      () => state,
      (method, url) => {
        if (method === "POST" && url === "/api/pax/resume") {
          state = controls();
          return json(state);
        }
        return undefined;
      },
    );
    await mount();
    expect(text('[data-testid="pax-resumes-by-itself"]')).toBe(PAX_PAUSE_COPY.resumesByItself(new Date(until), "America/Chicago"));
    await click(q('[data-testid="button-pax-resume"]'));
    expect(apiRequest.mock.calls.filter(([m, u]) => m === "POST" && u === "/api/pax/resume")).toHaveLength(1);
    expect(text('[data-testid="pax-status-line"]')).toContain(PAX_LABELS.active);
  });

  it("a controls read the server refused renders the refusal with retry and no stance", async () => {
    apiRequest.mockImplementation(async (method: string, url: string) => {
      if (method === "GET" && url === "/api/pax/controls") throw new Error(`503: ${PAX_PAUSE_COPY.checkFailedRefusal}`);
      return json({});
    });
    await mount();
    const err = q('[data-testid="pax-controls-error"]');
    expect(err, "error state").not.toBeNull();
    expect(err!.textContent).toContain(PAX_PAUSE_COPY.checkFailedRefusal);
    expect(q('[data-testid="pax-stance-control"]')).toBeNull();
    expect(q('[data-testid="pax-status-line"]')).toBeNull();
  });

  it("shows a skeleton while the controls load", async () => {
    apiRequest.mockImplementation(() => new Promise<never>(() => {}));
    await mount();
    const loading = q('[data-testid="pax-controls-loading"]');
    expect(loading).not.toBeNull();
    expect(loading!.getAttribute("aria-busy")).toBe("true");
  });
});

// ── 6. Scheduled prompts ───────────────────────────────────────────────────

describe("scheduled prompts", () => {
  const prompts = [
    { id: 11, name: "Monday lead pull", isActive: true, lastRunAt: null, lastRunStatus: "skipped_paused", nextRunAt: null },
    { id: 12, name: "Friday recap", isActive: false, lastRunAt: null, lastRunStatus: "error", nextRunAt: null },
    { id: 13, name: "Daily comps", isActive: true, lastRunAt: null, lastRunStatus: "success", nextRunAt: null },
  ];

  it("renders skips as neutral, never as Error, and errors as Error", async () => {
    serve(() => controls({ runsOnItsOwn: { ...(controls().runsOnItsOwn as Record<string, unknown>), scheduledPrompts: prompts } }));
    await mount();
    expect(text('[data-testid="scheduled-prompt-11-status"]')).toBe(PAX_PAGE_COPY.promptSkippedPaused);
    expect(text('[data-testid="scheduled-prompt-11"]')).not.toContain(PAX_PAGE_COPY.promptError);
    expect(text('[data-testid="scheduled-prompt-12-status"]')).toBe(PAX_PAGE_COPY.promptError);
    expect(text('[data-testid="scheduled-prompt-13-status"]')).toBe(PAX_PAGE_COPY.promptOk);
    expect(text('[data-testid="run-row-scheduled-prompts"]')).toContain("2 of 3 on");
  });

  it("Pause on a prompt PATCHes /api/ai/scheduled-tasks/:id { isActive:false } — no /toggle", async () => {
    serve(
      () => controls({ runsOnItsOwn: { ...(controls().runsOnItsOwn as Record<string, unknown>), scheduledPrompts: prompts } }),
      (method, url) => (method === "PATCH" && url === "/api/ai/scheduled-tasks/11" ? json({ success: true }) : undefined),
    );
    await mount();
    await click(q('[data-testid="button-prompt-pause-11"]'));
    const patches = apiRequest.mock.calls.filter(([m, u]) => m === "PATCH" && String(u).startsWith("/api/ai/scheduled-tasks/"));
    expect(patches).toHaveLength(1);
    expect(patches[0][1]).toBe("/api/ai/scheduled-tasks/11");
    expect(patches[0][2]).toEqual({ isActive: false });
    expect(apiRequest.mock.calls.some(([, u]) => String(u).includes("/toggle"))).toBe(false);
    expect(q('[data-testid="button-prompt-resume-12"]')).not.toBeNull();
  });
});

// ── 6b. My county sites (PX-7) ─────────────────────────────────────────────

describe("My county sites", () => {
  const SITES = [
    { host: "assessor.example.gov", label: "Cochise assessor" },
    { host: "recorder.example.gov", label: "Cochise recorder" },
  ];

  async function typeInto(el: HTMLElement | null, value: string) {
    expect(el, "input to type into").not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(el!, value);
      el!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function submitForm() {
    await act(async () => {
      q('[data-testid="my-sites-form"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
  }

  /** A server that keeps the list the page PATCHes, like the real route. */
  function serveSites(initial: typeof SITES, overrides: Record<string, unknown> = {}) {
    let state = controls({ mySites: initial, ...overrides });
    serve(
      () => state,
      (method, url, body) => {
        if (method === "PATCH" && url === "/api/pax/controls") {
          state = controls({ mySites: (body as { mySites: typeof SITES }).mySites, ...overrides });
          return json(state);
        }
        return undefined;
      },
    );
  }

  const sitePatches = () => apiRequest.mock.calls.filter(([m, u]) => m === "PATCH" && u === "/api/pax/controls");

  it("lists each site's name and host, with the glossary copy and the one-line limit", async () => {
    serveSites(SITES);
    await mount();
    expect(text('[data-testid="pax-my-sites-card"]')).toContain(PAX_MY_SITES_COPY.title);
    expect(text('[data-testid="my-sites-limit-line"]')).toBe(PAX_MY_SITES_COPY.limitLine);
    for (const s of SITES) {
      const row = text(`[data-testid="my-site-${s.host}"]`);
      expect(row).toContain(s.label);
      expect(row).toContain(s.host);
    }
    expect(q('[data-testid="my-sites-empty"]')).toBeNull();
  });

  it("an org with no sites sees the empty line, not a blank card", async () => {
    serveSites([]);
    await mount();
    expect(text('[data-testid="my-sites-empty"]')).toBe(PAX_MY_SITES_COPY.empty);
    expect(q('[data-testid="my-sites-list"]')).toBeNull();
  });

  it("a controls response from before PX-7 (no mySites key) renders as empty, not as a crash", async () => {
    serve(() => controls());
    await mount();
    expect(text('[data-testid="my-sites-empty"]')).toBe(PAX_MY_SITES_COPY.empty);
  });

  it("adding keeps the pasted page with its host and PATCHes the whole list", async () => {
    serveSites(SITES);
    await mount();
    await typeInto(q('[data-testid="input-site-label"]'), "Cochise treasurer");
    await typeInto(q('[data-testid="input-site-address"]'), "https://Treasurer.Example.gov/search?x=1");
    await submitForm();
    expect(sitePatches()).toHaveLength(1);
    expect(sitePatches()[0][2]).toEqual({ mySites: [...SITES, { host: "treasurer.example.gov", page: "/search?x=1", label: "Cochise treasurer" }] });
    expect(toasts.map((t) => t.title)).toContain(PAX_MY_SITES_COPY.added("Cochise treasurer"));
    expect(text('[data-testid="my-site-treasurer.example.gov/search?x=1"]')).toContain("treasurer.example.gov/search?x=1");
  });

  it("a site added without a name is listed under its host", async () => {
    serveSites([]);
    await mount();
    await typeInto(q('[data-testid="input-site-address"]'), "assessor.example.gov");
    await submitForm();
    expect(sitePatches()[0][2]).toEqual({ mySites: [{ host: "assessor.example.gov", label: "assessor.example.gov" }] });
  });

  it.each([
    ["something that is not an address", "not an address"],
    ["credentials", "https://user:pw@assessor.example.gov/"],
    ["an IP address", "http://10.0.0.1/"],
    ["an internal name", "http://localhost:3000/"],
  ])("refuses %s on the page, says so, and sends nothing", async (_name, pasted) => {
    serveSites(SITES);
    await mount();
    await typeInto(q('[data-testid="input-site-address"]'), pasted);
    await submitForm();
    expect(text('[data-testid="my-sites-problem"]')).toBe(PAX_MY_SITES_COPY.notAddress);
    expect(sitePatches()).toHaveLength(0);
  });

  // 2026-12-31: another page on a listed website used to be refused as a repeat,
  // which kept out a second county on a shared records site. Only the same page is.
  it.each([
    ["the same page twice", "https://assessor.example.gov/", "", "alreadyListed"],
    ["a name that is taken", "https://assessor.example.gov/other", "COCHISE assessor ", "nameTaken"],
    ["an address with a port", "https://assessor.example.gov:8443/other", "", "hasPort"],
    ["an address that is too long", `https://assessor.example.gov/?q=${"a".repeat(600)}`, "", "tooLong"],
  ] as const)("refuses %s, says why, and sends nothing", async (_name, address, name, line) => {
    serveSites(SITES);
    await mount();
    await typeInto(q('[data-testid="input-site-label"]'), name);
    await typeInto(q('[data-testid="input-site-address"]'), address);
    await submitForm();
    expect(text('[data-testid="my-sites-problem"]')).toBe(PAX_MY_SITES_COPY[line]);
    expect(sitePatches()).toHaveLength(0);
  });

  it("a second county on a listed website is added, and removing one leaves the other", async () => {
    serveSites([{ host: "records.example.com", label: "Cochise" }]);
    await mount();
    await typeInto(q('[data-testid="input-site-label"]'), "Pima");
    await typeInto(q('[data-testid="input-site-address"]'), "https://records.example.com/pima/search");
    await submitForm();
    expect(sitePatches()[0][2]).toEqual({
      mySites: [{ host: "records.example.com", label: "Cochise" }, { host: "records.example.com", page: "/pima/search", label: "Pima" }],
    });
    await click(q('[data-testid="button-remove-site-records.example.com"]'));
    expect(sitePatches()[1][2]).toEqual({ mySites: [{ host: "records.example.com", page: "/pima/search", label: "Pima" }] });
  });

  it("removing PATCHes the list without that site, and the icon button has a label", async () => {
    serveSites(SITES);
    await mount();
    const btn = q('[data-testid="button-remove-site-assessor.example.gov"]');
    expect(btn?.getAttribute("aria-label")).toBe(`${PAX_MY_SITES_COPY.removeButton}: Cochise assessor`);
    await click(btn);
    expect(sitePatches()).toHaveLength(1);
    expect(sitePatches()[0][2]).toEqual({ mySites: [SITES[1]] });
    expect(toasts.map((t) => t.title)).toContain(PAX_MY_SITES_COPY.removed("Cochise assessor"));
    expect(q('[data-testid="my-site-assessor.example.gov"]')).toBeNull();
  });

  it("every input has a label tied to it", async () => {
    serveSites([]);
    await mount();
    for (const id of ["my-site-label", "my-site-address"]) {
      expect(q(`label[for="${id}"]`), `${id} has no <label>`).not.toBeNull();
      expect(q(`#${id}`), `${id} input missing`).not.toBeNull();
    }
  });

  it("a member sees the list read-only: no form, no remove buttons, and the ask-an-owner line", async () => {
    serveSites(SITES, { canChangeStance: false });
    await mount();
    expect(text('[data-testid="my-sites-read-only"]')).toBe(PAX_MY_SITES_COPY.readOnly);
    expect(q('[data-testid="my-sites-form"]')).toBeNull();
    expect(q('[data-testid="button-remove-site-assessor.example.gov"]')).toBeNull();
    expect(q('[data-testid="my-site-assessor.example.gov"]')).not.toBeNull();
  });

  it("the page types no copy of its own for the card — it reads the glossary", () => {
    // Comments stripped first: the page's own comments name the card, and a comment is not copy.
    const src = stripComments(read(PAGE_REL));
    expect(src).toContain("PAX_MY_SITES_COPY");
    for (const line of [PAX_MY_SITES_COPY.title, PAX_MY_SITES_COPY.intro, PAX_MY_SITES_COPY.limitLine, PAX_MY_SITES_COPY.empty, PAX_MY_SITES_COPY.notAddress]) {
      expect(src, `"${line}" is typed inline on the page`).not.toContain(line);
    }
  });
});

// ── 7. Source contracts ────────────────────────────────────────────────────

describe("source contracts (the deletions this page replaced)", () => {
  const page = read(PAGE_REL);

  it("the page reads only the org-truth routes and prints no Undo", () => {
    expect(page).toContain('"/api/pax/controls"');
    expect(page).toContain('"/api/pax/pause"');
    expect(page).toContain('"/api/pax/resume"');
    expect(page).toContain("/api/pax/receipts");
    expect(page).not.toContain("/api/me/autonomy");
    expect(page).not.toMatch(/\bUndo\b/);
    expect(page).not.toContain("@/components/ui/slider");
    expect(page).not.toMatch(/confiden(?!tial)/i);
  });

  it("the replaced components are gone, with no importer left", () => {
    for (const rel of [
      "client/src/components/settings/autopilot-setup.tsx",
      "client/src/components/settings/autonomy-panel.tsx",
      "client/src/components/ai-settings.tsx",
      "client/src/components/pax-tasks-settings-tab.tsx",
      "client/src/components/workflows-settings-tab.tsx",
    ]) {
      expect(fs.existsSync(path.join(ROOT, rel)), `${rel} is back`).toBe(false);
    }
    const settings = read("client/src/pages/settings.tsx");
    for (const gone of ["AutonomyPanel", "AISettings", "PaxTasksSettingsTab", "WorkflowsSettingsTab", "ByokSettings", "feature.autonomy-matrix", "useFlag("]) {
      expect(settings, `settings.tsx still references ${gone}`).not.toContain(gone);
    }
    expect(settings).toContain("PAX_SETTINGS_COPY.bucketLabel");
    expect(settings).toContain("href={PAX_CONTROLS_PATH}");
    // VALID_TABS stays at 7 — no eighth tab (founder question 9).
    const tabs = settings.slice(settings.indexOf("const VALID_TABS = ["), settings.indexOf("] as const;", settings.indexOf("const VALID_TABS = [")));
    expect((tabs.match(/"[a-z-]+"/g) ?? []).length).toBe(7);
    const quickFind = read("client/src/components/settings/SettingsQuickFind.tsx");
    expect(quickFind).not.toContain("Autonomy matrix");
    expect(quickFind).toContain("href: PAX_CONTROLS_PATH");
    const builder = read("client/src/components/workflow-builder.tsx");
    expect(builder).not.toContain("WorkflowBuilderPanel");
  });

  it("the cadences the page prints match the job roster and the send chokepoint", () => {
    const roster = read("server/jobs/jobRegistry.ts");
    expect(roster).toMatch(/name:\s*"lead_nurturing",\s*intervalMs:\s*15 \* MIN/);
    expect(PAX_FIXED_RULES.leadScoringCadence).toBe("every 15 min");
    expect(roster).toMatch(/name:\s*"finance_agent",\s*intervalMs:\s*30 \* MIN/);
    expect(PAX_FIXED_RULES.borrowerRemindersCadence).toBe("every 30 min");
    const tcpa = read("server/services/tcpaCompliance.ts");
    expect(tcpa).toMatch(/local(?:Time)? < 8 \|\| local(?:Time)? >= 21/);
    expect(PAX_FIXED_RULES.textHours).toBe("8 am–9 pm");
  });
});

// ── 8. Daily limits, own narrower settings, reset all rails (PX-3) ─────────

describe("PX-3: limits card, member card, reset button — glossary copy only", () => {
  const NO_CAPS = { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null };
  const ORG_RAILS = {
    records: { leads: "ask", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" },
    sends: "ask",
  };
  const px3 = (overrides: Record<string, unknown> = {}) =>
    controls({
      rails: ORG_RAILS,
      limits: { ...NO_CAPS, asksPerDay: 10 },
      members: {},
      effective: { rails: { ...ORG_RAILS, records: { ...ORG_RAILS.records, leads: "draft" } }, limits: { ...NO_CAPS, asksPerDay: 4 } },
      ...overrides,
    });

  it("renders the limits card with the glossary title, intro and one labelled input per cap", async () => {
    const { PAX_LIMIT_COPY } = await import("../../shared/pax-glossary");
    const { PAX_LIMIT_KEYS } = await import("../../shared/pax-controls");
    serve(() => px3());
    await mount();
    const card = q('[data-testid="pax-limits-card"]');
    expect(card, "limits card missing").not.toBeNull();
    expect(card!.textContent).toContain(PAX_LIMIT_COPY.title);
    expect(card!.textContent).toContain(PAX_LIMIT_COPY.intro);
    expect(PAX_LIMIT_KEYS).toHaveLength(4);
    for (const k of PAX_LIMIT_KEYS) {
      const input = q(`[data-testid="limit-${k}"]`) as HTMLInputElement | null;
      expect(input, `input for ${k}`).not.toBeNull();
      expect(card!.textContent).toContain(PAX_LIMIT_COPY.labels[k]);
      expect(container.querySelector(`label[for="limit-${k}"]`), `label for ${k}`).not.toBeNull();
    }
    // The stored cap is shown; an uncapped one is blank (placeholder "No limit").
    expect((q('[data-testid="limit-asksPerDay"]') as HTMLInputElement).value).toBe("10");
    expect((q('[data-testid="limit-browseCallsPerDay"]') as HTMLInputElement).value).toBe("");
  });

  it("a member sees the limits disabled with the admin hint", async () => {
    const { PAX_LIMIT_COPY } = await import("../../shared/pax-glossary");
    serve(() => px3({ canChangeStance: false }));
    await mount();
    expect((q('[data-testid="limit-asksPerDay"]') as HTMLInputElement).disabled).toBe(true);
    expect(q('[data-testid="button-save-limits"]')).toBeNull();
    expect(text('[data-testid="pax-limits-read-only"]')).toBe(PAX_LIMIT_COPY.adminHint);
    expect(q('[data-testid="button-reset-rails"]'), "a member must not be offered the reset").toBeNull();
  });

  it("the member card offers no rail wider than the org's, and shows what applies from `effective`", async () => {
    const { PAX_LIMIT_COPY } = await import("../../shared/pax-glossary");
    serve(() => px3({ canChangeStance: false }));
    await mount();
    const card = q('[data-testid="pax-member-card"]');
    expect(card, "member card missing").not.toBeNull();
    expect(card!.textContent).toContain(PAX_LIMIT_COPY.memberTitle);
    // Org leads rail = ask: watch, draft, ask are offered; act_and_report is not.
    for (const l of ["watch", "draft", "ask"]) {
      expect(q(`[data-testid="member-rail-leads-${l}"]`), `leads ${l}`).not.toBeNull();
    }
    expect(q('[data-testid="member-rail-leads-act_and_report"]'), "wider than the org").toBeNull();
    // Sends stop at ask (the ceiling); the org's sends rail is ask.
    expect(q('[data-testid="member-rail-sends-act_and_report"]')).toBeNull();
    // Properties is act_and_report at the org: the member may pick any level.
    expect(q('[data-testid="member-rail-properties-act_and_report"]')).not.toBeNull();
    // What applies is the server's `effective` (4), not the org's 10.
    expect(text('[data-testid="member-applies-asksPerDay"]')).toContain("4");
    expect(text('[data-testid="member-applies-browseCallsPerDay"]')).toContain(PAX_LIMIT_COPY.memberNoLimit);
    expect(text('[data-testid="pax-member-limit-note"]')).toBe(PAX_LIMIT_COPY.memberLimitNote);
    expect(q('[data-testid="button-clear-my-override"]')!.textContent).toBe(PAX_LIMIT_COPY.memberClear);
  });

  it("Clear my narrower settings PATCHes only the caller's own override route with nulls", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    serve(
      () => px3(),
      (method, url, body) => {
        if (url === "/api/pax/controls/my-override") {
          calls.push({ method, url, body });
          return json(px3());
        }
        return undefined;
      },
    );
    await mount();
    await click(q('[data-testid="button-clear-my-override"]'));
    expect(calls).toEqual([{ method: "PATCH", url: "/api/pax/controls/my-override", body: { rails: null, limits: null } }]);
  });

  it("Reset all rails is two-step: the first tap asks, the second POSTs reset-rails; the copy says what resets and what does not", async () => {
    const { PAX_LIMIT_COPY } = await import("../../shared/pax-glossary");
    const posts: string[] = [];
    serve(
      () => px3(),
      (method, url) => {
        if (method === "POST" && url === "/api/pax/controls/reset-rails") {
          posts.push(url);
          return json(px3());
        }
        return undefined;
      },
    );
    await mount();
    const btn = q('[data-testid="button-reset-rails"]');
    expect(btn!.textContent).toBe(PAX_LIMIT_COPY.resetButton);
    expect(text('[data-testid="rail-reset"]')).toContain(PAX_LIMIT_COPY.resetWhat);
    expect(text('[data-testid="rail-reset-keeps"]')).toBe(PAX_LIMIT_COPY.resetWhatNot);
    await click(btn);
    expect(posts, "one tap must not reset anything").toEqual([]);
    expect(q('[data-testid="button-reset-rails"]')!.textContent).toBe(PAX_LIMIT_COPY.resetConfirm);
    await click(q('[data-testid="button-reset-rails"]'));
    expect(posts).toEqual(["/api/pax/controls/reset-rails"]);
    expect(toasts.map((t) => t.title)).toContain(PAX_LIMIT_COPY.resetDone);
  });

  it("a response without limits (an older server) renders no PX-3 cards and does not crash", async () => {
    serve(() => controls());
    await mount();
    expect(q('[data-testid="pax-limits-card"]')).toBeNull();
    expect(q('[data-testid="pax-member-card"]')).toBeNull();
  });

  it("the page types none of the PX-3 copy inline (glossary only)", async () => {
    const { PAX_LIMIT_COPY } = await import("../../shared/pax-glossary");
    const page = read(PAGE_REL);
    for (const s of [PAX_LIMIT_COPY.title, PAX_LIMIT_COPY.memberTitle, PAX_LIMIT_COPY.resetButton, PAX_LIMIT_COPY.memberClear, PAX_LIMIT_COPY.labels.asksPerDay]) {
      expect(page, `"${s}" is typed inline`).not.toContain(`"${s}"`);
      expect(page).not.toContain(`>${s}<`);
    }
  });
});
