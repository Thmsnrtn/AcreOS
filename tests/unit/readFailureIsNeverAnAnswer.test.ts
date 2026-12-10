/**
 * DEFECT-0281 — a failed read is never an answer.
 *
 * A client read whose FAILURE path (not-ok branch, catch handler, try/catch, or
 * a fallback over an unchecked read) yields a literal hands its caller a value
 * that renders exactly like a real answer about the customer's own data: "No
 * templates yet", "No comps data available", "no cash basis on the ledger".
 * The regex ratchet (scripts/ratchets/empty-on-failure.json) reads one spelling
 * of that; this gate reads the defect, parsed with the TypeScript compiler
 * (tests/helpers/emptyOnFailure.ts), so a comment is never read.
 *
 * Every site that remains is a deliberate KEEP — a preference sync, decorative
 * context, a fail-closed authority check, an explicit "unknown" the UI renders
 * as such, an action's result — keyed by file + enclosing function + shape and
 * held to its EXACT count, so a new site beside a kept one, or a kept one that
 * moved or went away, fails. The triage behind each row is the census:
 * docs/evidence/2026-12-08/empty-on-failure-census.md.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { keyOf, scanEmptyOnFailure, SHAPES, type Shape } from "../helpers/emptyOnFailure";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** KEEP register. Each `why` is the census verdict in one line. */
const ALLOW: Record<string, { n: number; why: string }> = {
  // Explicit "unknown" the UI renders as unknown, not as an answer.
  "client/src/components/mobile/FounderMobileBottomNav.tsx#FounderMobileBottomNav#catch-handler": { n: 2, why: "null = a source unread; the badge renders '?' (DEFECT-0129)" },
  "client/src/components/mobile/FounderMobileBottomNav.tsx#FounderMobileBottomNav#not-ok-branch": { n: 1, why: "null = a source unread; the badge renders '?' (DEFECT-0129)" },
  "client/src/pages/borrower-portal.tsx#BorrowerDashboard#try-catch": { n: 1, why: "autopay status null: the switch is disabled and says 'We couldn't check your autopay setup'" },
  "client/src/pages/borrower-portal.tsx#BorrowerDashboard#not-ok-branch": { n: 1, why: "autopay status null: the switch is disabled and says 'We couldn't check your autopay setup'" },
  // Local-first preference syncs: a failed read keeps the local value and logs it.
  "client/src/contexts/accessibility-context.tsx#fetchServerAccessibility#try-catch": { n: 1, why: "preference sync — local prefs kept, logged" },
  "client/src/contexts/theme-context.tsx#fetchServerPreferences#try-catch": { n: 1, why: "preference sync — local theme kept, logged" },
  "client/src/hooks/use-list-view.ts#fetchServer#try-catch": { n: 1, why: "preference sync — local list views kept, logged" },
  "client/src/hooks/use-ui-state.ts#fetchServerValue#try-catch": { n: 1, why: "preference sync — local UI state kept, logged" },
  "client/src/lib/version-check.ts#fetchServerSha#try-catch": { n: 1, why: "telemetry: no SHA means skip this build check; nothing is claimed" },
  // Decorative / configuration, failing to the conservative default.
  "client/src/contexts/feature-flags-context.tsx#refresh#try-catch": { n: 1, why: "flags fail closed (all off); configuration, not the customer's data" },
  "client/src/contexts/feature-flags-context.tsx#refresh#not-ok-branch": { n: 1, why: "flags fail closed (all off); configuration, not the customer's data" },
  "client/src/contexts/tenant-theme-context.tsx#TenantThemeProvider#catch-handler": { n: 1, why: "branding: default accent/logo; decorative" },
  "client/src/contexts/tenant-theme-context.tsx#TenantThemeProvider#not-ok-ternary": { n: 1, why: "branding: default accent/logo; decorative" },
  "client/src/pages/outreach/mail/compose.tsx#ComposeTab#try-catch": { n: 1, why: "saved views: the section renders only when views exist; a failure shows nothing and claims nothing" },
  "client/src/pages/sign-document.tsx#SignDocumentPage#try-catch": { n: 1, why: "E-SIGN consent fails closed: consent is required again" },
  "client/src/pages/sign-document.tsx#SignDocumentPage#not-ok-branch": { n: 1, why: "E-SIGN consent fails closed: consent is required again" },
  // The literal is a UI flag or an error state, not data.
  "client/src/components/pax-copilot-rail.tsx#PaxCopilotRail#catch-handler": { n: 1, why: "setSessionRestored(true): a flag; the failure is logged and a fresh thread opens" },
  "client/src/hooks/useOfflineSync.ts#useOfflineSync#try-catch": { n: 1, why: "setSyncStatus('error'): the failure IS the rendered state" },
  "client/src/hooks/useOfflineSync.ts#useOfflineSync#catch-handler": { n: 1, why: "queued-write replay: `true` classifies an HTTP error for retry; not a read" },
  "client/src/hooks/use-provider-status.ts#useProviderStatus#catch-handler": { n: 1, why: "setFailed(true): callers say 'couldn't check', never 'not configured' (W10.1)" },
  "client/src/components/settings/notification-quiet-hours.tsx#NotificationQuietHours#catch-handler": { n: 1, why: "setLoad('failed'): controls stay disabled behind an alert with Retry (DEFECT-0278)" },
  "client/src/pages/blind-offer-wizard.tsx#autoLoadComps#try-catch":{ n: 1, why: "setAutoLoadState('error'): the failure IS the rendered state" },
  "client/src/pages/borrower-portal.tsx#handleGenerateStatement#try-catch": { n: 1, why: "an error message object, rendered as the error" },
  "client/src/pages/data-export.tsx#handleArchive#try-catch": { n: 1, why: "setArchiveState('error'): the failure IS the rendered state" },
  "client/src/pages/finance.tsx#fetchDunningData#try-catch": { n: 1, why: "toasts the failure; null tells the caller nothing was read" },
  "client/src/pages/founder/features.tsx#load#not-ok-branch": { n: 1, why: "setError('Founder access required.'): an error message" },
  "client/src/pages/founder/solene-chat.tsx#SoleneChatPage#try-catch": { n: 1, why: "setConvoListLoading(false) beside setConvoListError(error): a loading flag" },
  "client/src/pages/property-tax.tsx#lookupPortal#try-catch": { n: 1, why: "setPortalUrl(null) beside a 'Couldn't look up portal' toast" },
  "client/src/pages/tools/landlocked.tsx#submit#try-catch": { n: 1, why: "setError(sentence): an error message" },
  "client/src/hooks/use-push-notifications.tsx#usePushNotifications#try-catch": { n: 1, why: "`false` = did not subscribe (an action result); the failure is toasted" },
  "client/src/hooks/use-push-notifications.tsx#usePushNotifications#not-ok-branch": { n: 1, why: "`false` = did not subscribe; 503 says 'not configured', any other status 'couldn't check' (DEFECT-0281)" },
  // Body parsed before the ok check, which then throws with the server's message.
  "client/src/pages/auction-worksheet.tsx#apiPost#catch-handler": { n: 1, why: "write helper (POST|PATCH): error-body parse before the ok check, which throws" },
  "client/src/pages/contractor-1099-nec.tsx#Contractor1099NecPage#catch-handler": { n: 1, why: "body parsed before the 422/ok checks, which render the refusal or throw" },
  "client/src/pages/tools/landlocked.tsx#submit#catch-handler": { n: 1, why: "body parsed before the 429/ok checks, which set an error message" },
};

/** Sites converted by DEFECT-0281: each file must stay free of the shape it had. */
const CONVERTED: Array<{ file: string; where: string; shape: Shape }> = [
  { file: "client/src/components/research-summary-panel.tsx", where: "ResearchSummaryPanel", shape: "try-catch" },
  { file: "client/src/hooks/use-is-founder.ts", where: "useIsFounder", shape: "try-catch" },
  { file: "client/src/hooks/use-is-founder.ts", where: "useIsFounder", shape: "not-ok-branch" },
  { file: "client/src/pages/founder/money.tsx", where: "MoneyContent", shape: "try-catch" },
];

const ROOT = path.resolve(process.cwd(), "client/src");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}
const files = walk(ROOT).map((f) => path.relative(process.cwd(), f).split(path.sep).join("/"));
const scans = files.map((f) => ({ file: f, ...scanEmptyOnFailure(f, readFileSync(f, "utf8")) }));
const sites = scans.flatMap((s) => s.sites);
const total = (k: "reads" | "queryFns") => scans.reduce((a, s) => a + s[k], 0);
const find = (src: string, file = "canary.tsx") => scanEmptyOnFailure(file, src).sites;

describe("a failed read is never an answer (DEFECT-0281)", () => {
  it("population floor: the whole client, its reads and its queryFns (measured 2026-12-08: 1012 / 546 / 470)", () => {
    expect(files.length).toBeGreaterThan(900);
    expect(total("reads")).toBeGreaterThan(450);
    expect(total("queryFns")).toBeGreaterThan(400);
    for (const c of CONVERTED) expect(files).toContain(c.file);
  });

  it("every file parses cleanly — a misparsed file is in the population but unread", () => {
    expect(scans.filter((s) => s.parseErrors > 0).map((s) => s.file)).toEqual([]);
    expect(scanEmptyOnFailure("probe.ts", "const = ;").parseErrors).toBeGreaterThan(0);
  });

  it("every read whose failure yields a literal is in the KEEP register", () => {
    const bad = sites.filter((s) => !ALLOW[keyOf(s)]).map((s) => `${s.file}:${s.line} ${s.shape} in ${s.where} → ${s.yields}`);
    expect(bad).toEqual([]);
  });

  it("each KEEP row holds exactly its count — it cannot grow, move or go stale", () => {
    const drift: string[] = [];
    for (const [key, { n }] of Object.entries(ALLOW)) {
      const got = sites.filter((s) => keyOf(s) === key).length;
      if (got !== n) drift.push(`${key}: register ${n}, found ${got}`);
    }
    expect(drift).toEqual([]);
  });

  it("the converted sites stay converted", () => {
    for (const c of CONVERTED) expect(sites.filter((s) => s.file === c.file && s.where === c.where && s.shape === c.shape), `${c.file}#${c.where}#${c.shape}`).toEqual([]);
  });

  describe("every converted read has a consumer that renders the failure", () => {
    const parse = (f: string) => ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    /** A `cond ? <QueryErrorState …/> : …` whose condition reads `<flag>`. */
    const rendersErrorOn = (file: string, flag: string): boolean => {
      let ok = false;
      const v = (n: ts.Node) => {
        if (ok) return;
        if (ts.isConditionalExpression(n) && n.condition.getText() === flag) {
          const t = n.whenTrue;
          const el = ts.isParenthesizedExpression(t) ? t.expression : t;
          if (ts.isJsxSelfClosingElement(el) && el.tagName.getText() === "QueryErrorState") ok = true;
        }
        ts.forEachChild(n, v);
      };
      v(parse(file));
      return ok;
    };
    it("research summary: comps failure renders QueryErrorState", () => {
      const f = "client/src/components/research-summary-panel.tsx";
      expect(rendersErrorOn(f, "compsFailed")).toBe(true);
      // …and `compsFailed` is the comps query's own isError, destructured.
      let bound = false;
      const v = (n: ts.Node) => {
        if (ts.isBindingElement(n) && n.propertyName?.getText() === "isError" && n.name.getText() === "compsFailed") bound = true;
        ts.forEachChild(n, v);
      };
      v(parse(f));
      expect(bound).toBe(true);
    });
    it("mail compose: templates failure renders QueryErrorState", () => {
      expect(rendersErrorOn("client/src/pages/outreach/mail/compose.tsx", "templates.isError")).toBe(true);
    });
    it("founder money: the banner is told the summary failed, and the runway section renders it", () => {
      let banner = false, section = false;
      const v = (n: ts.Node) => {
        if (ts.isJsxSelfClosingElement(n)) {
          const attr = (name: string) => n.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);
          if (n.tagName.getText() === "CfoPositionBanner" && attr("summaryState")?.initializer?.getText().includes("summaryQuery.isError")) banner = true;
          if (n.tagName.getText() === "RunwaySection" && attr("isError")?.initializer?.getText().includes("summaryQuery.isError")) section = true;
        }
        ts.forEachChild(n, v);
      };
      v(parse("client/src/pages/founder/money.tsx"));
      expect({ banner, section }).toEqual({ banner: true, section: true });
    });
  });

  describe("canaries: the defect hidden in each extraction shape is found", () => {
    const red: Array<[Shape, string, string]> = [
      ["not-ok-branch", "if (!r.ok) return []", "async function f() { const r = await fetch('/api/x'); if (!r.ok) return []; return r.json(); }"],
      ["not-ok-branch", "block, object of zeros", "async function f() { const r = await fetch('/api/x'); if (!r.ok) { log(); return { total: 0 }; } return r.json(); }"],
      ["not-ok-branch", "if (r.ok) … else return false", "async function f() { const r = await fetch('/api/x'); if (r.ok) { return r.json(); } else return false; }"],
      ["not-ok-branch", "r.ok === false", "async function f() { const r = await fetch('/api/x'); if (r.ok === false) return null; return r.json(); }"],
      ["not-ok-branch", "setter in an effect", "function C() { useEffect(() => { (async () => { const r = await fetch('/api/x'); if (!r.ok) { setItems([]); return; } setItems(await r.json()); })(); }, []); }"],
      ["not-ok-branch", "inside a queryFn, any callee", "const q = useQuery({ queryKey: ['x'], queryFn: async () => { const r = await getThing(); if (!r.ok) return { count: 0 }; return r.json(); } });"],
      ["not-ok-ternary", "r.ok ? r.json() : []", "const q = useQuery({ queryKey: ['x'], queryFn: () => fetch('/api/x').then((r) => r.ok ? r.json() : []) });"],
      ["not-ok-ternary", "in a .then callback outside a queryFn", "function C() { useEffect(() => { fetch('/api/x').then((r) => (r.ok ? r.json() : [])).then(setRows); }, []); }"],
      ["not-ok-branch", "in a .then callback outside a queryFn", "function C() { useEffect(() => { fetch('/api/x').then((r) => { if (!r.ok) return { items: [] }; return r.json(); }).then(setData); }, []); }"],
      ["not-ok-ternary", "!r.ok ? null : …", "async function f() { const r = await fetch('/api/x'); return !r.ok ? null : r.json(); }"],
      ["catch-handler", ".catch(() => [])", "const q = useQuery({ queryKey: ['x'], queryFn: () => apiRequest('GET', '/api/x').then((r) => r.json()).catch(() => []) });"],
      ["catch-handler", "DEFECT-0280: .catch(() => ({ simulation: null }))", "async function f() { const d = await fetch('/api/p').then((r) => r.json()).catch(() => ({ simulation: null })); return d; }"],
      ["catch-handler", ".then(ok, () => 0)", "async function f() { return apiRequest('GET', '/api/x').then((r) => r.json(), () => 0); }"],
      ["catch-handler", "a named default", "const EMPTY = { items: [] };\nasync function f() { return fetch('/api/x').then((r) => r.json()).catch(() => EMPTY); }"],
      ["catch-handler", "catch setter in an effect", "function C() { useEffect(() => { fetch('/api/x').then(okOrThrow).then((r) => r.json()).then(setRows).catch(() => setRows([])); }, []); }"],
      ["try-catch", "catch { return [] }", "async function f() { try { const r = await apiRequest('GET', '/api/x'); return r.json(); } catch { return []; } }"],
      ["try-catch", "catch setter", "async function load() { try { setRows(await fetchJsonArray('/api/x')); } catch { setRows([]); } }"],
      ["try-catch", "queryFn swallowing a nullOn404 throw", "const q = useQuery({ queryKey: ['x'], queryFn: async () => { try { return await nullOn404(await fetch('/api/x')); } catch { return null; } } });"],
      ["unchecked-fallback", "DEFECT-0280: || 500000 over an unchecked read", "async function f() { const r = await fetch('/api/p'); const d = await r.json(); return d.totalValue || 500000; }"],
      ["unchecked-fallback", "?? [] in a .then after an unchecked parse", "function f() { return fetch('/api/x').then((r) => r.json()).then((d) => d.items ?? []); }"],
    ];
    for (const [shape, label, src] of red) {
      it(`red: ${shape} — ${label}`, () => expect(find(src).map((s) => s.shape)).toContain(shape));
    }
    it("every shape has at least one red canary", () => {
      expect(new Set(red.map(([s]) => s))).toEqual(new Set(SHAPES));
    });

    const green: Array<[string, string]> = [
      ["a comment naming the shape", "// if (!res.ok) return []; fetch('/api/x').catch(() => [])\nconst y = 1;"],
      ["an error-body parse in the not-ok branch", "async function f() { const r = await fetch('/api/x'); if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.message); } return r.json(); }"],
      ["an error-body parse in a 404 branch", "async function f() { const r = await fetch('/api/x'); if (r.status === 404) { const b = await r.json().catch(() => null); return { notEncoded: true, b }; } if (!r.ok) throw new Error('x'); return r.json(); }"],
      ["an error-body parse in a catch clause", "async function f() { try { return await apiRequest('GET', '/api/x'); } catch (e) { const m = await (e as any).res.json().catch(() => null); throw new Error(m); } }"],
      ["not-ok throws", "async function f() { const r = await fetch('/api/x'); if (!r.ok) throw new Error('x'); return r.json(); }"],
      ["okOrThrow by reference, then a shape default", "function f() { return fetch('/api/x').then(okOrThrow).then((r) => r.json()).then((d) => d.items ?? []); }"],
      ["a checked read, then a shape default", "async function f() { const r = await fetch('/api/x'); if (!r.ok) throw new Error('x'); const d = await r.json(); return d.items ?? []; }"],
      ["a bare fire-and-forget catch", "function f() { fetch('/api/beacon').catch(() => {}); }"],
      ["a write outside a queryFn", "async function f() { return apiRequest('POST', '/api/x', {}).catch(() => null); }"],
      ["a non-read catch outside a queryFn", "async function f() { return navigator.clipboard.writeText('x').catch(() => false); }"],
    ];
    for (const [label, src] of green) {
      it(`green: ${label}`, () => expect(find(src)).toEqual([]));
    }
  });
});
