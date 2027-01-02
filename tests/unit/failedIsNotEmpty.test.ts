/**
 * FAILED IS NOT EMPTY — the ratchet.
 *
 * A page that reads a query's `data` and renders an empty state without ever
 * looking at the query's error tells a customer their book is empty when the
 * truth is that AcreOS could not read it. This file holds the MEASUREMENT
 * (tests/helpers/queryErrorConsumption.ts, a TypeScript-AST analysis, not a
 * regex), the POPULATION it reads, and the baselines that may only shrink.
 *
 * The behavioural proof for the four doors fixed with this change is
 * failedIsNotEmptyPages.test.tsx. The per-FILE QueryErrorState ratchet is a
 * separate gate and is not touched here.
 *
 * Three properties, each with a falsifier in this file:
 *   1. the analyzer reads each extraction shape correctly   -> CANARIES
 *   2. the population is the real one, not a list we typed  -> DERIVED REGISTER
 *   3. the counts can only go down                          -> BASELINES
 */
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  analyzeSource,
  blindReadsOf,
  collectQueryHooks,
  violationsOf,
  type HookInfo,
} from "../helpers/queryErrorConsumption";

// This test parses every page and component in client/src: a repo-wide sweep.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "client/src");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
};

// ── 1. CANARIES: one fixture per shape the analyzer claims to read ─────────
const FIXTURE_HOOKS = [
  {
    path: "client/src/hooks/useThing.ts",
    text: `import { useQuery } from "@tanstack/react-query";
export function useThing() { return useQuery({ queryKey: ["thing"] }); }
export function useThingViaIdentifier() { const q = useQuery({ queryKey: ["t2"] }); return q; }
export function useWrapped() { return useThing(); }
export function useDropsError() { const q = useQuery({ queryKey: ["d"] }); return { items: q.data ?? [], isLoading: q.isLoading }; }
export function useExposesError() { const q = useQuery({ queryKey: ["e"] }); return { items: q.data ?? [], isError: q.isError }; }
export function useSpreads() { const q = useQuery({ queryKey: ["s"] }); return { ...q, extra: 1 }; }
export function useMutates() { return useMutation({ mutationFn: async () => 1 }); }`,
  },
];
const hooksOf = (): Map<string, HookInfo> => collectQueryHooks(FIXTURE_HOOKS);
const analyze = (body: string) =>
  analyzeSource(
    `import { useQuery } from "@tanstack/react-query";\nfunction C() {\n${body}\n return null; }`,
    "fixture.tsx",
    hooksOf(),
  );

describe("queryErrorConsumption — the analyzer reads each shape (canaries)", () => {
  it("collects direct, identifier-returned, wrapper-of-wrapper and spreading hooks; not mutations", () => {
    const h = hooksOf();
    expect(h.get("useThing")?.kind).toBe("direct");
    expect(h.get("useThingViaIdentifier")?.kind).toBe("direct");
    expect(h.get("useWrapped")?.kind).toBe("direct");
    expect(h.get("useSpreads")?.exposesError).toBe(true);
    expect(h.get("useExposesError")?.exposesError).toBe(true);
    expect(h.get("useDropsError")?.exposesError).toBe(false);
    expect(h.has("useMutates")).toBe(false);
  });

  const cases: Array<[string, string, number, number]> = [
    // [name, body, violations, blind reads]
    ["destructure data only", `const { data } = useQuery({ queryKey: ["a"] }); void data;`, 1, 0],
    ["destructure data + isError", `const { data, isError } = useQuery({ queryKey: ["a"] }); void data; void isError;`, 0, 0],
    ["renamed destructure", `const { data: rows, error: failure } = useQuery({ queryKey: ["a"] }); void rows; void failure;`, 0, 0],
    ["renamed data only", `const { data: rows } = useQuery({ queryKey: ["a"] }); void rows;`, 1, 0],
    ["rest is delegated", `const { data, ...rest } = useQuery({ queryKey: ["a"] }); void data; void rest;`, 0, 0],
    ["identifier, data only", `const q = useQuery({ queryKey: ["a"] }); void q.data;`, 1, 0],
    ["identifier, data + isError", `const q = useQuery({ queryKey: ["a"] }); void q.data; void q.isError;`, 0, 0],
    ["identifier handed on", `const q = useQuery({ queryKey: ["a"] }); render(q);`, 0, 0],
    ["inline .data", `void useQuery({ queryKey: ["a"] }).data;`, 1, 0],
    ["status counts as the error", `const { data, status } = useQuery({ queryKey: ["a"] }); void data; void status;`, 0, 0],
    ["isLoading is not the error", `const { data, isLoading } = useQuery({ queryKey: ["a"] }); void data; void isLoading;`, 1, 0],
    ["direct hook, data only", `const { data } = useThing(); void data;`, 1, 0],
    ["direct hook, identifier returned", `const { data } = useThingViaIdentifier(); void data;`, 1, 0],
    ["wrapper of wrapper, data only", `const { data } = useWrapped(); void data;`, 1, 0],
    ["derived hook exposing error, payload only", `const { items } = useExposesError(); void items;`, 1, 0],
    ["derived hook exposing error, consumed", `const { items, isError } = useExposesError(); void items; void isError;`, 0, 0],
    ["derived hook dropping error is a blind read", `const { items } = useDropsError(); void items;`, 0, 1],
    ["derived hook, state keys alone are not a read", `const { isLoading } = useDropsError(); void isLoading;`, 0, 0],
    ["spreading hook, data only", `const { data } = useSpreads(); void data;`, 1, 0],
    ["nothing read: not at risk", `useQuery({ queryKey: ["a"] });`, 0, 0],
  ];
  for (const [name, body, v, b] of cases) {
    it(`${name} -> ${v} violation(s), ${b} blind`, () => {
      const a = analyze(body);
      expect(a.undetermined, "must classify, never skip").toEqual([]);
      expect(a.uses.length).toBe(1);
      expect(violationsOf(a).length).toBe(v);
      expect(blindReadsOf(a).length).toBe(b);
    });
  }

  it("an array destructure is COUNTED as undetermined, never skipped", () => {
    const a = analyze(`const [first] = useQuery({ queryKey: ["a"] }) as any; void first;`);
    expect(a.undetermined.length).toBe(1);
  });

  it("a comment naming isError does not count as consuming it", () => {
    const a = analyze(`// isError is handled elsewhere\nconst { data } = useQuery({ queryKey: ["a"] }); void data; /* error */`);
    expect(violationsOf(a).length).toBe(1);
  });
});

// ── 2. POPULATION: derived from the door pages, not typed ──────────────────
const DOOR_PAGES: Record<string, string[]> = {
  Today: ["today"],
  Deals: ["deals"],
  Inbox: ["inbox"],
  Finance: ["finance", "money"],
  Map: ["maps"],
  Pax: ["pax"],
};

const resolveAlias = (spec: string): string | null => {
  if (!spec.startsWith("@/")) return null;
  const base = path.join(SRC, spec.slice(2));
  for (const c of [base + ".tsx", base + ".ts", path.join(base, "index.tsx")]) if (existsSync(c)) return c;
  return null;
};

const allHooks = (): Map<string, HookInfo> =>
  collectQueryHooks(
    walk(path.join(SRC, "hooks")).map((p) => ({ path: path.relative(ROOT, p), text: readFileSync(p, "utf8") })),
  );

interface Row { file: string; doors: string[]; uses: number; violations: number; blind: number }

function deriveRegister(hooks: Map<string, HookInfo>): Row[] {
  const reg = new Map<string, Row>();
  for (const [door, pages] of Object.entries(DOOR_PAGES)) {
    for (const pg of pages) {
      const pf = path.join(SRC, "pages", pg + ".tsx");
      const sf = ts.createSourceFile(pf, readFileSync(pf, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const files = new Set<string>([pf]);
      for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
        const r = resolveAlias(st.moduleSpecifier.text);
        if (r && /\/(components|pages)\//.test(r) && !/\/components\/ui\//.test(r)) files.add(r);
      }
      for (const f of files) {
        const rel = path.relative(ROOT, f);
        const a = analyzeSource(readFileSync(f, "utf8"), rel, hooks);
        expect(a.undetermined, `${rel}: every query call must be classified`).toEqual([]);
        if (a.uses.length === 0 && f !== pf) continue;
        const cur = reg.get(rel) ?? { file: rel, doors: [], uses: a.uses.length, violations: violationsOf(a).length, blind: blindReadsOf(a).length };
        if (!cur.doors.includes(door)) cur.doors.push(door);
        reg.set(rel, cur);
      }
    }
  }
  return [...reg.values()].sort((x, y) => (x.file < y.file ? -1 : 1));
}

// ── 3. BASELINES: every number below may only go DOWN ──────────────────────
// `violations` = query reads whose error is consumed nowhere, through a hook
// that could have told the caller. `blind` = reads through a hook that never
// exposes an error at all (the fix is the hook). Lower a number in the same
// commit that earns it; never raise one.
const REGISTER: Row[] = [
{ file: "client/src/components/OriginationFactsPanel.tsx", doors: ["Finance"], uses: 2, violations: 1, blind: 0 },
  { file: "client/src/components/activity-timeline.tsx", doors: ["Deals"], uses: 1, violations: 0, blind: 0 },
  // 3 -> 5 on 2026-12-31: who may delete a field, and how many records use it.
  { file: "client/src/components/custom-fields.tsx", doors: ["Deals"], uses: 5, violations: 0, blind: 0 },
  // 4 -> 1 (2026-12-31): the checklist, its templates and the loan link say they failed. Left: the stage gate, re-read on every stage change.
  { file: "client/src/components/deal-detail-content.tsx", doors: ["Deals"], uses: 5, violations: 1, blind: 0 },
  { file: "client/src/components/deals/DealCoach.tsx", doors: ["Deals"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/deals/ForecastCalibration.tsx", doors: ["Deals"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/finance/CollateralWatchPanel.tsx", doors: ["Finance"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/finance/CustomerOutcomeCard.tsx", doors: ["Finance"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/finance/FinanceBook.tsx", doors: ["Finance"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/finance/NotePaymentLink.tsx", doors: ["Finance"], uses: 1, violations: 0, blind: 0 },
  // 1 -> 0 (2026-12-08): the portfolio-summary query now renders QueryErrorState on error instead of the skeleton forever.
  // uses 3 -> 4 (2026-12-20, DEFECT-0171): the note heroes read the whole-book figures (useFinanceBookFigures); its error renders QueryErrorState.
  // uses 4 -> 5 (2027-01-01): a landlord's rent card; its error renders QueryErrorState.
  { file: "client/src/components/finance/PersonaFinanceHero.tsx", doors: ["Finance"], uses: 5, violations: 0, blind: 0 },
  { file: "client/src/components/getting-started-checklist.tsx", doors: ["Today"], uses: 2, violations: 0, blind: 0 },
  { file: "client/src/components/layout-sidebar.tsx", doors: ["Inbox"], uses: 9, violations: 4, blind: 3 },
  { file: "client/src/components/maps/AreaDataPanel.tsx", doors: ["Map"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/maps/LandCoveragePanel.tsx", doors: ["Map"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/maps/MarketHeatPanel.tsx", doors: ["Map"], uses: 2, violations: 0, blind: 0 },
  { file: "client/src/components/maps/ParcelFactsPanel.tsx", doors: ["Map"], uses: 1, violations: 0, blind: 0 },
  // 2026-12-20: 4 -> 1. The three note strips read useNoteBookFigures and
  // render an error that is not the empty state (DEFECT-0171 client residue).
  { file: "client/src/components/maps/PersonaMapStrip.tsx", doors: ["Map"], uses: 6, violations: 1, blind: 0 },
  { file: "client/src/components/maps/SampleParcelPreview.tsx", doors: ["Map"], uses: 1, violations: 0, blind: 0 },
  // 2 -> 1 (2026-12-31): a connected mailbox is not asked for again when the list fails. Left: the optional message summary.
  { file: "client/src/components/native-mail-panel.tsx", doors: ["Inbox"], uses: 4, violations: 1, blind: 0 },
  // 2026-12-30: the thread moved into Finance's loan panel. Its one count without an error branch is the unread badge.
  { file: "client/src/components/notes/BorrowerMessagesPanel.tsx", doors: ["Finance"], uses: 2, violations: 1, blind: 0 },
  { file: "client/src/components/notes/NoteStatements.tsx", doors: ["Finance"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/notes/PropertyHasNoteWarning.tsx", doors: ["Finance"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/pax/pax-overflow-menu.tsx", doors: ["Pax"], uses: 1, violations: 0, blind: 1 },
  { file: "client/src/components/property-combobox.tsx", doors: ["Deals","Finance"], uses: 2, violations: 1, blind: 0 },
  { file: "client/src/components/provider-readiness-banner.tsx", doors: ["Inbox"], uses: 2, violations: 1, blind: 0 },
  // DEFECT-0169 (2026-12-14): finance's borrower picker is LeadCombobox now, so
  // record-pickers joins the Finance door's population; its reads consume errors.
  { file: "client/src/components/record-pickers.tsx", doors: ["Finance"], uses: 6, violations: 0, blind: 0 },
  { file: "client/src/components/saved-views-selector.tsx", doors: ["Deals"], uses: 1, violations: 1, blind: 0 },
  // 4 -> 2 (2026-12-31): channels and direct messages say they failed. Left: teammate names and who is online.
  { file: "client/src/components/team-chat-panel.tsx", doors: ["Inbox"], uses: 7, violations: 2, blind: 2 },
  { file: "client/src/components/today/FirstDealCard.tsx", doors: ["Today"], uses: 1, violations: 0, blind: 0 },
  // uses 3 -> 4 (2026-12-08): the first-value read for the tax / buy-and-hold /
  // wholesale CTAs, whose error is consumed (a failed read shows no CTA).
  { file: "client/src/components/today/FirstValueCta.tsx", doors: ["Today"], uses: 4, violations: 0, blind: 0 },
  { file: "client/src/components/today/MorningBrief.tsx", doors: ["Today"], uses: 2, violations: 0, blind: 0 },
  { file: "client/src/components/today/OutcomePrompt.tsx", doors: ["Today"], uses: 1, violations: 0, blind: 0 },
  // 2026-12-18: last night's tax-sale matches (GET /api/today/overnight-matches); a failed read renders QueryErrorState.
  { file: "client/src/components/today/OvernightMatches.tsx", doors: ["Today"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/today/ParcelAlerts.tsx", doors: ["Today"], uses: 1, violations: 0, blind: 0 },
  { file: "client/src/components/today/VerticalSurfaces.tsx", doors: ["Today"], uses: 2, violations: 0, blind: 1 },
  // 2026-12-23: the flags read FlaggedRoute used to make itself, moved here so a
  // button can ask the same question. The app-wide count is unchanged.
  { file: "client/src/components/when-route-on.tsx", doors: ["Map"], uses: 1, violations: 0, blind: 1 },
  { file: "client/src/pages/deals.tsx", doors: ["Deals"], uses: 3, violations: 0, blind: 0 },
  // uses 11 -> 9, violations 8 -> 6 (2026-12-14, DEFECT-0169): the two useLeads()
  // reads (borrower join, borrower picker) left; borrowers are read by id and the
  // picker searches on the server through record-pickers.
  // uses 9 -> 10 (2026-12-20, DEFECT-0171): the tiles read the whole-book figures (useFinanceBookFigures); its error renders QueryErrorState and the tiles say "—".
  { file: "client/src/pages/finance.tsx", doors: ["Finance"], uses: 10, violations: 5, blind: 1 },
  // uses 4 -> 5 (2026-12-31): the open email is read on its own, so its Star and Mark read say what is true now; its error renders QueryErrorState.
  { file: "client/src/pages/inbox.tsx", doors: ["Inbox"], uses: 5, violations: 0, blind: 1 },
  { file: "client/src/pages/maps.tsx", doors: ["Map"], uses: 5, violations: 3, blind: 0 },
  { file: "client/src/pages/money.tsx", doors: ["Finance"], uses: 0, violations: 0, blind: 0 },
  { file: "client/src/pages/pax.tsx", doors: ["Pax"], uses: 7, violations: 4, blind: 2 },
  { file: "client/src/pages/today.tsx", doors: ["Today"], uses: 7, violations: 0, blind: 1 },
];

/** Doors whose own files are at zero and must stay there. */
const ZERO_VIOLATION_FILES = [
  "client/src/pages/today.tsx",
  "client/src/pages/deals.tsx",
  "client/src/pages/inbox.tsx",
  // CashStrip.tsx left this list when it stopped being a query component: its
  // sparkline history is handed down from the page's ONE Today read
  // (todayCannotStormItsOwnCap.test.ts), and today.tsx does not render the strip
  // when that read failed — so it has no query whose error it could drop.
  "client/src/components/today/FirstValueCta.tsx",
  "client/src/components/today/VerticalSurfaces.tsx",
  "client/src/components/today/OvernightMatches.tsx",
  "client/src/components/getting-started-checklist.tsx",
];

// Re-baselined once when main was merged in (files +1, uses +3, violations +1, blind +1):
// the additions arrived from main outside the four doors fixed here (door files
// are unchanged except pax.tsx gaining a query use). Down-only from here.
// Train 2 composition (2026-12-06): violations 387 -> 386. The four reads the
// Train 1 members added without this gate present (the AI-key chip, both BYOK
// plan reads, the rent column on the property list) were FIXED, not counted,
// and the chart-library removal deleted one more. blind 40 -> 41 is the single
// read of useSetbackEnvelope in subdivision-plan-editor.tsx: that hook carries
// its failure as { kind: "error" } and the editor renders it, but the analyzer
// cannot see a tagged union (see HOOKS_THAT_DROP_THE_ERROR). It is an analyzer
// limit recorded as such, not a customer-visible blind read.
// #1037 (2026-12-08): violations 386 -> 353, measured. The QueryErrorState pass
// gives the customer pages' primary reads an error branch, the eleven pages it
// once deferred for the bundle ceiling included.
// DEFECT-0169 (2026-12-14): violations measured 348 -> 345 on main 8ec0ea38b —
// finance's two useLeads() reads and the document generator's left.
// 2026-12-31: 345 -> 309, measured. The smaller panels that said "nothing here"
// on a failed read (failedIsNotEmptyPanels.test.tsx).
// 2026-12-31, second group: 309 -> 292, measured. The deal checklist, the loan on
// a closed sale, connected inboxes, team chat, notification settings and six more.
// Then 292 -> 287: five pages that read the server's error as an answer
// (failedAnswerIsNotData.test.tsx).
// Then 287 -> 284: a loan's payments and a campaign's suggestions
// (failedPaymentsAreNotZero.test.tsx).
const GLOBAL = { files: 808, uses: 859, violations: 284, blind: 41 };

const HOOKS_THAT_DROP_THE_ERROR = [
  "useAuth", "useFeatureFlags", "useOnboarding", "usePaxAskById", "usePaxNeedsYouCount",
  "usePaxPaused", "useRealtime", "useSavedFilters", "useWebSocketChannel", "useWhiteLabel",
  // ANALYZER LIMIT, not a dropped error: useSetbackEnvelope returns a tagged
  // union and carries the failure as { kind: "error", error, retry } — which
  // its one caller renders. The analyzer only recognises an `error`/`isError`
  // key on a plain returned object, so it reads this hook as blind. Remove this
  // entry when the analyzer learns the tagged-union shape.
  "useSetbackEnvelope",
];

describe("failed is not empty — door register (derived population)", () => {
  const hooks = allHooks();
  const derived = deriveRegister(hooks);

  it("the register is exactly the derived population (a new query component cannot escape)", () => {
    expect(derived.map((r) => r.file)).toEqual(REGISTER.map((r) => r.file));
  });

  for (const row of REGISTER) {
    it(`${row.file}: uses=${row.uses} (vacuity), violations<=${row.violations}, blind<=${row.blind}`, () => {
      const m = derived.find((r) => r.file === row.file)!;
      expect(m, "row must be in the derived population").toBeTruthy();
      expect(m.doors).toEqual(row.doors);
      // Exact: a parser that silently stops matching a member reads as clean.
      expect(m.uses, "query-use count changed — re-baseline deliberately").toBe(row.uses);
      expect(m.violations, "new unconsumed error, or a fix not yet ratcheted down").toBe(row.violations);
      expect(m.blind, "new read through an error-dropping hook, or a fix not yet ratcheted down").toBe(row.blind);
    });
  }

  it("Today, Deals and Inbox page files and the Today components hold zero violations", () => {
    for (const f of ZERO_VIOLATION_FILES) {
      const m = derived.find((r) => r.file === f);
      expect(m, `${f} must stay in the population`).toBeTruthy();
      expect(m!.violations, f).toBe(0);
    }
  });
});

describe("failed is not empty — global down-only ratchet", () => {
  it("client/src/pages + components never gain an unconsumed query error", () => {
    const hooks = allHooks();
    let files = 0, uses = 0, violations = 0, blind = 0;
    const undetermined: string[] = [];
    for (const dir of ["pages", "components"]) {
      for (const f of walk(path.join(SRC, dir))) {
        files++;
        const rel = path.relative(ROOT, f);
        const a = analyzeSource(readFileSync(f, "utf8"), rel, hooks);
        uses += a.uses.length;
        violations += violationsOf(a).length;
        blind += blindReadsOf(a).length;
        for (const u of a.undetermined) undetermined.push(`${rel}:${u.line} ${u.why}`);
      }
    }
    expect(undetermined, "a call the analyzer cannot classify is a finding, not a skip").toEqual([]);
    expect(files, "population floor: the scan must still read the whole tree").toBeGreaterThanOrEqual(GLOBAL.files);
    expect(uses, "population floor: query uses found").toBeGreaterThanOrEqual(GLOBAL.uses);
    expect(violations, "unconsumed query errors may only shrink").toBeLessThanOrEqual(GLOBAL.violations);
    expect(blind, "reads through error-dropping hooks may only shrink").toBeLessThanOrEqual(GLOBAL.blind);
  });

  it("the hooks that drop the error are exactly the pinned list (fix the hook, then shrink it)", () => {
    const dropping = [...allHooks().values()].filter((h) => !h.exposesError).map((h) => h.name).sort();
    expect(dropping).toEqual([...HOOKS_THAT_DROP_THE_ERROR].sort());
  });
});
