// @vitest-environment jsdom
/**
 * Founder ruling: intro blurbs are for NEW pages only — automatic, no dismiss
 * button, no per-user setting, no local-storage flag. A door's explanatory
 * sentence shows only while the page has no data for the org, and a page never
 * shows more than one.
 *
 * Two halves, because a gate proves its property only over what it reads:
 *   1. BEHAVIOUR — the real DoorHeading, rendered in each data state.
 *   2. POPULATION — the real door pages, parsed: every intro door routes its
 *      sentence through DoorHeading with a state derived from its own query
 *      (error included), and no door keeps a second, always-on sentence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fs from "node:fs";
import path from "node:path";
import {
  DoorHeading,
  doorDataState,
  doorIntroVisible,
  type DoorDataState,
} from "../../client/src/components/door-heading";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(state: DoorDataState, extra: Partial<React.ComponentProps<typeof DoorHeading>> = {}) {
  act(() => {
    root.render(
      <DoorHeading title="Deals" intro="From offer to closed, all on one rail." state={state} titleTestId="t" {...extra} />,
    );
  });
}

describe("DoorHeading — the intro follows the page's data", () => {
  it.each<[DoorDataState, boolean]>([
    ["empty", true],
    ["loading", false],
    ["error", false],
    ["data", false],
  ])("state %s → intro visible: %s (title always renders)", (state, visible) => {
    render(state);
    expect(container.querySelector('[data-testid="t"]')?.textContent).toBe("Deals");
    expect(!!container.querySelector('[data-testid="door-intro"]')).toBe(visible);
    expect(container.querySelectorAll('[data-testid="door-intro"]').length).toBe(visible ? 1 : 0);
  });

  it("collapses on its own when data arrives — same mount, no button", () => {
    render("empty");
    expect(container.querySelector('[data-testid="door-intro"]')).not.toBeNull();
    render("data");
    expect(container.querySelector('[data-testid="door-intro"]')).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });

  it("an embedded door renders the intro alone so the title never doubles", () => {
    render("empty", { omitTitle: true });
    expect(container.querySelector('[data-testid="t"]')).toBeNull();
    expect(container.querySelector('[data-testid="door-intro"]')).not.toBeNull();
  });

  it("does not read or write browser storage", () => {
    const get = vi.spyOn(Storage.prototype, "getItem");
    const set = vi.spyOn(Storage.prototype, "setItem");
    render("empty");
    render("data");
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });
});

describe("doorDataState — unknown is never empty", () => {
  it("failed load is error, even with a zero count", () => {
    expect(doorDataState({ isError: true, count: 0 })).toBe("error");
    expect(doorDataState({ isError: true, count: undefined })).toBe("error");
  });
  it("no result yet is loading, never empty", () => {
    expect(doorDataState({ isLoading: true, count: undefined })).toBe("loading");
    expect(doorDataState({ count: undefined })).toBe("loading");
    expect(doorDataState({ isLoading: true, count: 0 })).toBe("loading");
  });
  it("zero rows is empty; any rows (sample/demo included) is data", () => {
    expect(doorDataState({ count: 0 })).toBe("empty");
    expect(doorDataState({ count: 1 })).toBe("data");
    expect(doorIntroVisible("empty")).toBe(true);
  });
});

// ── population ───────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

/** Every customer door (plus Inbox and Settings), and where its header lives. */
const DOORS: Array<{ door: string; files: string[]; hasIntro: boolean }> = [
  { door: "Today", files: ["client/src/pages/today.tsx"], hasIntro: false },
  { door: "Map", files: ["client/src/pages/maps.tsx"], hasIntro: false },
  { door: "Deals", files: ["client/src/pages/deals.tsx"], hasIntro: true },
  { door: "Finance", files: ["client/src/pages/finance.tsx"], hasIntro: true },
  { door: "Pax", files: ["client/src/pages/pax.tsx"], hasIntro: true },
  { door: "Inbox", files: ["client/src/pages/inbox.tsx"], hasIntro: true },
  { door: "Settings", files: ["client/src/pages/settings.tsx"], hasIntro: true },
];

/** Balanced-paren slice starting at the `(` after `start`. */
function callArgs(src: string, start: number): string {
  let depth = 0;
  for (let i = src.indexOf("(", start); i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(src.indexOf("(", start) + 1, i);
  }
  return "";
}

describe("every door — population", () => {
  it("enumerates the five doors plus Inbox and Settings", () => {
    expect(DOORS.map((d) => d.door)).toEqual(["Today", "Map", "Deals", "Finance", "Pax", "Inbox", "Settings"]);
    for (const d of DOORS) for (const f of d.files) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true);
  });

  for (const d of DOORS.filter((x) => x.hasIntro)) {
    it(`${d.door}: ONE intro, through DoorHeading, driven by its own query incl. failure`, () => {
      for (const f of d.files) {
        const src = read(f);
        expect(src, `${f} must render <DoorHeading`).toContain("<DoorHeading");
        // Exactly one intro per page.
        expect((src.match(/<DoorHeading/g) ?? []).length, `${f} stacks intros`).toBe(1);
        const at = src.indexOf("doorDataState(");
        expect(at, `${f} must derive its state with doorDataState`).toBeGreaterThan(-1);
        const args = callArgs(src, at);
        // Failure is a first-class input: a failed load must not read as empty.
        expect(args, `${f} must pass its query's error into doorDataState`).toMatch(/isError\s*:|Error/);
        // And a count that can be undefined while the query has no result.
        expect(args, `${f} must pass a count`).toMatch(/count\s*:/);
      }
    });
  }

  for (const d of DOORS.filter((x) => !x.hasIntro)) {
    it(`${d.door}: has no explanatory blurb to collapse`, () => {
      for (const f of d.files) {
        const src = read(f);
        expect(src).not.toContain("<DoorHeading");
        expect(src).not.toContain("acr-cc-greeting-soft");
      }
    });
  }

  it("Finance stacks no second sentence: the /money header is title-only", () => {
    const money = read("client/src/pages/money.tsx");
    expect(money).toContain('data-testid="text-money-title"');
    expect(money).not.toMatch(/<p[\s>]/);
    expect(money).not.toContain("portfolio health");
  });

  it("no intro door keeps a static always-on intro sentence of its own", () => {
    const sentences: Record<string, string[]> = {
      "client/src/pages/deals.tsx": ["Acquisitions and dispositions."],
      "client/src/pages/pax.tsx": ["anything about your portfolio"],
      "client/src/pages/inbox.tsx": ["Nothing waiting."],
      "client/src/pages/settings.tsx": ["Tune the workspace."],
    };
    for (const [file, list] of Object.entries(sentences)) {
      const src = read(file);
      for (const s of list) {
        // Each sentence exists once, and only as the value of an `intro=` prop.
        const idx = src.indexOf(s);
        expect(idx, `${file} lost "${s}"`).toBeGreaterThan(-1);
        expect(src.indexOf(s, idx + 1), `${file} repeats "${s}"`).toBe(-1);
        const before = src.slice(Math.max(0, idx - 400), idx);
        expect(before.lastIndexOf("intro="), `${file}: "${s}" is outside intro=`).toBeGreaterThan(before.lastIndexOf("/>"));
      }
    }
  });

  it("finance's intro sentence comes from the persona vocabulary registry, still as an intro= value", () => {
    // The sentence moved from a literal in finance.tsx into the registry
    // (personaVocabulary.ts "finance.heading" / "finance.heading.soft") so a
    // non-note persona is not told it is on "the paper side". The door still
    // passes it ONLY as `intro=` (shown while the book has no data), never as
    // always-on copy of its own.
    const fin = read("client/src/pages/finance.tsx");
    expect(fin).not.toContain("The paper side.");
    expect(fin).toContain("intro={`${headingLead} ${headingSoft}`}");
    const vocab = read("client/src/lib/personaVocabulary.ts");
    expect(vocab).toContain('"finance.heading"');
    expect(vocab).toContain("The paper side.");
    expect(vocab).toContain("Notes, payments, and statements — kept straight.");
  });

  it("no per-user dismiss: no door intro touches storage or a dismiss control", () => {
    const comp = read("client/src/components/door-heading.tsx");
    expect(comp).not.toMatch(/localStorage|sessionStorage|dismiss|<button|onClick/i);
  });
});
