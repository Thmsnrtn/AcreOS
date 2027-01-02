/**
 * Getting Started — honest destinations, plan-honest steps, one first step.
 *
 * From the 2026-12-05 staging walks (empty orgs, build 5317b6f0):
 *  B. a checklist item must land where the step is DONE ("Import your note
 *     portfolio" went to /finance; Today's own CTA opens the real import at
 *     /notes?action=new);
 *  C. a free org was sent to /settings/byok, which fires GET /api/byok → 403,
 *     and was told to "bring your own Twilio, SendGrid, Lob…", which its plan
 *     cannot do;
 *  D. an empty org saw up to four competing "start here" modules;
 *  E. a red dot overlapped the top-left corner of every dialog.
 * (A — the seeded-campaign leak — is a real-database test:
 *  gettingStartedSeededOrg.realdb.test.ts.)
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { ONBOARDING_CHECKLIST_DATA } from "../../client/src/data/onboarding-checklist-data";
import { getChecklistItems } from "../../client/src/lib/onboarding-checklist";
import { planMayConnectProviders, planMayListByok } from "../../client/src/lib/byok-plan";

const src = (rel: string) => stripComments(readFileSync(join(__dirname, "..", "..", rel), "utf8"));

const FIVE_CORE = ["land_flipper", "note_investor", "buy_and_hold", "residential_wholesaler", "tax_lien_deed"] as const;

/** Where each step's work is actually done. Anything else is a wrong destination. */
const DONE_HERE: Record<string, readonly string[]> = {
  // 2027-01-02: the map was allowed here, but nothing opened on the map is saved, so the step never ticked.
  propertyLookup: ["/properties?action=new"], // the add-property dialog
  lead: ["/leads?action=new"], // the add-lead dialog
  import: ["/leads?import=1"], // the CSV importer
  campaign: ["/campaigns"],
  deal: ["/deals?action=new", "/leads"], // the new-deal dialog / a lead's Make this a deal
  // Finance → Record payment for loans the lender wrote; a bought note takes it on its own page.
  notePayment: ["/finance", "/notes"],
  noteImport: ["/notes?action=new"], // the note-tape import
  noteBuy: ["/notes/pipeline?action=new"], // the new-purchase dialog
  certificate: ["/redemption-clock?action=new"], // the add-certificate dialog
};

// 2026-12-22: the three pages open their form through one hook, which reads
// `?action=new` (tests/unit/paletteVerbsArrive.test.tsx opens it for real).
const CREATE_DIALOG = /\[isCreateOpen, setIsCreateOpen\] = useCreateDialog\(/;
/** The page that must handle each ?query destination, and the code that proves it does. */
const PAGE_HANDLES: Array<{ href: string; file: string; pattern: RegExp }> = [
  { href: "/leads?action=new", file: "client/src/pages/leads.tsx", pattern: CREATE_DIALOG },
  { href: "/leads?import=1", file: "client/src/pages/leads.tsx", pattern: /get\("import"\) === "1"/ },
  { href: "/notes?action=new", file: "client/src/pages/notes.tsx", pattern: /actionFromUrl === "new"/ },
  { href: "/deals?action=new", file: "client/src/pages/deals.tsx", pattern: CREATE_DIALOG },
  { href: "/properties?action=new", file: "client/src/pages/properties.tsx", pattern: CREATE_DIALOG },
  { href: "/notes/pipeline?action=new", file: "client/src/pages/notes-pipeline.tsx", pattern: /get\("action"\) === "new"/ },
  { href: "/redemption-clock?action=new", file: "client/src/pages/redemption-clock.tsx", pattern: /get\("action"\) === "new"/ },
];

describe("B — checklist items land where the step is done (five core types)", () => {
  for (const bt of FIVE_CORE) {
    it(`${bt}: every step's destination is where its work happens`, () => {
      const items = getChecklistItems(ONBOARDING_CHECKLIST_DATA, bt, { includeConnectServices: false });
      expect(items.length).toBeGreaterThan(0); // vacuity
      for (const item of items) {
        const allowed = DONE_HERE[item.id];
        expect(allowed, `unknown step id ${item.id}`).toBeTruthy();
        expect(allowed, `${bt}/${item.id} → ${item.href}`).toContain(item.href);
      }
    });
  }

  it("the note investor's import opens the note import, not the Finance overview", () => {
    const imp = getChecklistItems(ONBOARDING_CHECKLIST_DATA, "note_investor").find((i) => i.id === "noteImport");
    expect(imp?.href).toBe("/notes?action=new");
  });

  it("every ?query destination is actually handled by its page", () => {
    const hrefs = new Set(
      FIVE_CORE.flatMap((bt) => getChecklistItems(ONBOARDING_CHECKLIST_DATA, bt).map((i) => i.href)).filter((h) => h.includes("?")),
    );
    expect(hrefs.size).toBeGreaterThan(0); // vacuity
    for (const href of hrefs) {
      const rule = PAGE_HANDLES.find((r) => r.href === href);
      expect(rule, `no page-handling rule for ${href}`).toBeTruthy();
      expect(src(rule!.file), `${rule!.file} must handle ${href}`).toMatch(rule!.pattern);
    }
  });

  it("Today's empty-state card uses the same honest destinations", () => {
    const today = src("client/src/pages/today.tsx");
    expect(today).not.toMatch(/Href: "\/finance"/); // the note import was sent to Finance
    expect(today).toMatch(/primaryLabel: "Import your note portfolio",\s*primaryHref: "\/notes\?action=new"/);
    for (const m of today.matchAll(/(?:primary|secondary)Href: "([^"]+)"/g)) {
      expect(PAGE_HANDLES.map((r) => r.href), m[1]).toContain(m[1]);
    }
  });
});

describe("C — nothing asks a free plan for what it cannot have", () => {
  it("plan rules mirror the server gate", () => {
    for (const free of [undefined, null, "", "free", "unknown"]) {
      expect(planMayListByok(free), String(free)).toBe(false);
      expect(planMayConnectProviders(free), String(free)).toBe(false);
    }
    expect(planMayListByok("starter")).toBe(true); // AI keys on every paid plan
    expect(planMayConnectProviders("starter")).toBe(false); // Twilio/SendGrid/Lob/data are Pro+
    expect(planMayConnectProviders("pro")).toBe(true);
    expect(planMayConnectProviders("scale")).toBe(true);
  });

  it("the connect-services step is dropped for a plan that cannot connect those accounts", () => {
    for (const bt of FIVE_CORE) {
      const withIt = getChecklistItems(ONBOARDING_CHECKLIST_DATA, bt);
      const without = getChecklistItems(ONBOARDING_CHECKLIST_DATA, bt, { includeConnectServices: false });
      expect(withIt.some((i) => i.id === "connectServices")).toBe(true);
      expect(without.some((i) => i.id === "connectServices")).toBe(false);
      expect(without).toHaveLength(withIt.length - 1);
    }
    // 2026-12-22 (founder ruling 16): the tier in effect, not the stored one,
    // so a trial org (stored Free, running on Pro) is offered the step.
    expect(src("client/src/components/getting-started-checklist.tsx")).toMatch(
      /includeConnectServices: planMayConnectProviders\(tierInEffect\(organization\)\)/,
    );
  });

  it.each([
    ["client/src/pages/settings/byok.tsx"],
    ["client/src/components/provider-settings.tsx"],
    ["client/src/pages/settings/pax-controls.tsx"],
  ])("%s does not request /api/byok until the plan allows it", (file) => {
    const code = src(file);
    // the query keyed on /api/byok is gated by `enabled`, which is the plan rule
    const m = code.match(/queryKey: \["\/api\/byok"\][^}]*?enabled: ([^,\n]+)/s) ?? code.match(/enabled: ([^,\n]+),\s*(?:queryFn|\})[^}]*?"\/api\/byok"/s);
    expect(m, `${file}: the /api/byok query has no enabled gate`).toBeTruthy();
    expect(m![1]).toMatch(/byokAllowed|mayList|planMayListByok/);
  });
});

describe("D — an empty Today has one primary first step", () => {
  const today = src("client/src/pages/today.tsx");

  it("the empty-state card is primary; the hero CTA and the checklist yield to it", () => {
    expect(today).toContain("<FirstValueCta secondary={showEmptyState} />");
    expect(today).toContain("<GettingStartedChecklist startCollapsed={showEmptyState} />");
  });

  it("the secondary treatments exist in the components", () => {
    expect(src("client/src/components/today/FirstValueCta.tsx")).toMatch(/variant=\{secondary \? "outline" : "default"\}/);
    const gs = src("client/src/components/getting-started-checklist.tsx");
    expect(gs).toMatch(/const collapsed = startCollapsed && !opened/);
    expect(gs).toMatch(/\{!collapsed && <CardContent/);
    expect(gs).toMatch(/aria-expanded=\{false\}/); // the expand control states what it does
  });
});

describe("E — the dialog's close dot does not overlap the content", () => {
  it("the traffic-light close sits entirely inside the panel's content padding", () => {
    const dialog = src("client/src/components/ui/dialog.tsx");
    const pad = dialog.match(/"modal-surface rounded-2xl p-(\d+)"/);
    expect(pad, "dialog content padding").toBeTruthy();
    const contentPaddingPx = Number(pad![1]) * 4;
    const pos = dialog.match(/traffic-light-close absolute left-([\d.]+) top-([\d.]+)/);
    expect(pos, "close dot position").toBeTruthy();
    const dotPx = Number(src("client/src/index.css").match(/\.traffic-light-close \{\s*width: (\d+)px/)![1]);
    const left = Number(pos![1]) * 4;
    const top = Number(pos![2]) * 4;
    expect(left + dotPx, "dot's right edge").toBeLessThanOrEqual(contentPaddingPx);
    expect(top + dotPx, "dot's bottom edge").toBeLessThanOrEqual(contentPaddingPx);
  });
});
