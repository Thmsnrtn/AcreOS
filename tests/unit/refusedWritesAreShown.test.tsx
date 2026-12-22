// @vitest-environment jsdom
/**
 * A refused create/record is SHOWN — in the server's own words — and the dialog
 * stays open.
 *
 * Staging 2026-12-04: a refused payment left the dialog open with nothing in
 * it; the lead/property hooks threw "<status>: Failed to create …", the county
 * hook said "Network error" whatever the server answered, and every caller that
 * interpolated `error.message` showed "400: <sentence>". `ApiError.message` is
 * "<status>: <text>" and the shared error copy collapses that to "Something
 * didn't work" — so the sentence the server took the trouble to send never
 * reached the person who needed it.
 *
 * ── The population ─────────────────────────────────────────────────────────
 * Every create/record call site in client/src that POSTs to one of the ten
 * resources (leads, properties, deals, notes, payments, campaigns, counties,
 * tasks, documents, listings). `POST_CREATORS` is measured by parsing the
 * source; a new creator that is not a MEMBER fails. Per member: the unit was
 * found (vacuity), it carries the server's sentence (refusalMessage /
 * serverSentence — never `error.message`, never a hardcoded "Network error"),
 * and the success path — not the error path — is what closes the dialog.
 *
 * ── Behaviour, where it can be rendered ────────────────────────────────────
 * The leads, properties, deals and payments hooks are driven over a mocked
 * fetch returning 400 `{ message }`; the toast the customer would see must
 * carry that sentence. (The Record-payment dialog is rendered end to end in
 * recordPaymentDialogSpeaks.test.tsx.) Other callers are page-local closures
 * that cannot be mounted without their page, so they are checked by parse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("../../client/src/hooks/use-toast", () => ({
  toast: toastSpy,
  useToast: () => ({ toast: toastSpy, toasts: [], dismiss: vi.fn() }),
}));
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

import { useCreateLead } from "../../client/src/hooks/use-leads";
import { useCreateProperty } from "../../client/src/hooks/use-properties";
import { useCreateDeal } from "../../client/src/hooks/use-deals";
import { useRecordPayment } from "../../client/src/hooks/use-payments";
import { refusalMessage, serverSentence } from "../../client/src/lib/error-utils";

const CLIENT = resolve(__dirname, "../../client/src");
const read = (rel: string) => stripComments(readFileSync(join(CLIENT, rel), "utf8"));

// ── the population ──────────────────────────────────────────────────────────
interface Member {
  resource: string;
  file: string;
  /** Opening text of the unit that owns the mutation. */
  unit: string;
  /** The caller that shows the refusal, when it is not the unit itself. */
  caller?: { file: string; unit: string };
  /** Awaiting another change; the member must still be FOUND. */
  pending?: string;
}
const MEMBERS: Member[] = [
  { resource: "leads", file: "hooks/use-leads.ts", unit: "export function useCreateLead(" },
  { resource: "leads (a cash buyer)", file: "components/wholesale/BuyerDialog.tsx", unit: "const save = useMutation(" },
  { resource: "properties", file: "hooks/use-properties.ts", unit: "export function useCreateProperty(" },
  { resource: "deals", file: "hooks/use-deals.ts", unit: "export function useCreateDeal(" },
  {
    resource: "notes",
    file: "hooks/use-notes.ts",
    unit: "export function useCreateNote(",
    pending: "the Create Note change carries the server's message from this hook and renders it in NoteForm",
  },
  {
    resource: "payments",
    file: "hooks/use-payments.ts",
    unit: "export function useRecordPayment(",
    caller: { file: "components/record-payment-modal.tsx", unit: "export function RecordPaymentModal(" },
  },
  {
    resource: "campaigns",
    file: "hooks/use-campaigns.ts",
    unit: "export function useCreateCampaign(",
    caller: { file: "components/campaigns-content.tsx", unit: "const onSubmit = (data: z.infer<typeof campaignFormSchema>)" },
  },
  { resource: "counties", file: "pages/counties.tsx", unit: "function useCreateTargetCounty(" },
  { resource: "tasks", file: "pages/tasks.tsx", unit: "const createMutation = useMutation(" },
  { resource: "listings", file: "pages/listings.tsx", unit: "const createMutation = useMutation(" },
  { resource: "documents (template)", file: "pages/documents.tsx", unit: "const createTemplateMutation = useMutation(" },
  { resource: "documents (generate)", file: "pages/documents.tsx", unit: "const generateDocMutation = useMutation(" },
  { resource: "documents (package)", file: "pages/documents.tsx", unit: "const createPackageMutation = useMutation(" },
  { resource: "documents (template editor)", file: "components/template-editor.tsx", unit: "const createMutation = useMutation(" },
];

/** Source from `opening` to the end of its balanced `(…)` / `{…}` — the unit. */
function unitOf(src: string, opening: string): string | null {
  const at = src.indexOf(opening);
  if (at === -1) return null;
  const paren = src.indexOf("(", at + opening.length - 1);
  let i = src.indexOf("{", at + opening.length - 1);
  // `const x = useMutation(` — walk the call's parentheses, not the first `{`.
  if (/useMutation\($/.test(opening)) i = paren;
  // `function f({ a, b }: Props) {` — skip the parameter list, whose `{` is a destructuring.
  else if (/function \w+\($/.test(opening)) {
    let d = 0;
    let j = paren;
    for (; j < src.length; j++) {
      if (src[j] === "(") d++;
      else if (src[j] === ")" && --d === 0) break;
    }
    i = src.indexOf("{", j);
  }
  const open = src[i];
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === open) depth++;
    else if (src[j] === close && --depth === 0) return src.slice(at, j + 1);
  }
  return null;
}

/** The body of the first `onError: (…) => { … }` in a unit — bounded, so a Cancel button's onClose() further down is not read as part of it. */
function errorHandlerOf(unit: string): string {
  const at = unit.indexOf("onError");
  if (at === -1) return "";
  const open = unit.indexOf("{", unit.indexOf("=>", at));
  let depth = 0;
  for (let j = open; j < unit.length; j++) {
    if (unit[j] === "{") depth++;
    else if (unit[j] === "}" && --depth === 0) return unit.slice(at, j + 1);
  }
  return "";
}

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n)) out.push(p);
  }
  return out;
}

const RESOURCE_POST = /apiRequest\(\s*"POST",\s*["`]\/api\/(?:leads|properties|deals|notes|payments|campaigns|target-counties|tasks|document-templates|generated-documents|document-packages|listings)["`]|fetch\(\s*api\.(?:leads|properties|deals|notes|payments|campaigns|tasks|listings)\.create\.path/g;

describe("the population: every create/record call site", () => {
  it("every POST creator in client/src is a member (and none is missing)", () => {
    const found: string[] = [];
    for (const abs of walk(CLIENT)) {
      const src = stripComments(readFileSync(abs, "utf8"));
      const n = [...src.matchAll(RESOURCE_POST)].length;
      if (n) found.push(`${relative(CLIENT, abs)} x${n}`);
    }
    const memberFiles = new Map<string, number>();
    for (const m of MEMBERS) memberFiles.set(m.file, (memberFiles.get(m.file) ?? 0) + 1);
    // payments' POST lives in the hook; the dialog is its caller.
    const expected = [...memberFiles].map(([f, n]) => `${f} x${n}`).sort();
    expect(found.sort()).toEqual(expected);
  });
});

describe("(c) per member: the server's sentence is carried and shown", () => {
  for (const m of MEMBERS) {
    it(`${m.resource} (${m.file})`, () => {
      const unit = unitOf(read(m.file), m.unit);
      expect(unit, `unit found: ${m.unit}`).not.toBeNull();
      expect(unit!.length).toBeGreaterThan(80);
      if (m.pending) {
        // Must still be found; the carry assertions wait for the change that owns them.
        return;
      }
      const shower = m.caller ? unitOf(read(m.caller.file), m.caller.unit) : unit;
      expect(shower, `caller found: ${m.caller?.unit}`).not.toBeNull();
      const onError = errorHandlerOf(shower!);
      expect(shower!, "has an onError").toContain("onError");
      expect(onError.length, "the onError body was located").toBeGreaterThan(20);
      expect(onError).toMatch(/refusalMessage\(|serverSentence\(/);
      // never the status-prefixed message, never a hardcoded excuse
      expect(onError).not.toMatch(/\$\{\s*(?:error|err)\??\.message/);
      expect(onError).not.toMatch(/Network error/);
      // the mutation function must not flatten the refusal into "Failed to …"
      expect(unit!).not.toMatch(/throw new Error\(`\$\{res\.status\}: Failed/);
      // a refusal does not close the dialog: closing belongs to onSuccess only
      expect(onError).not.toMatch(/set\w*Open\(false\)|onSuccess\(\)|onClose\(\)/);
    });
  }
});

// ── behaviour: the hooks over a mocked 400 ──────────────────────────────────
let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
const SENTENCE = "A lead with this email already exists in your account.";
const refusal = () =>
  new Response(JSON.stringify({ error: "BAD_REQUEST", message: SENTENCE, statusCode: 400 }), { status: 400, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  toastSpy.mockClear();
  fetchMock = vi.fn(async () => refusal());
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function runHook(useHook: () => { mutateAsync: (v: never) => Promise<unknown> }, vars: unknown): Promise<unknown> {
  let captured: unknown;
  function Probe() {
    const m = useHook();
    React.useEffect(() => {
      m.mutateAsync(vars as never).catch((e: unknown) => {
        captured = e;
      });
    }, []);
    return null;
  }
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
    await new Promise((r) => setTimeout(r, 20));
  });
  return captured;
}

describe("(c) behaviour: a 400 { message } reaches the customer", () => {
  it("leads: the toast carries the server's sentence", async () => {
    const err = await runHook(useCreateLead as never, { firstName: "A", lastName: "B", status: "new" });
    expect(serverSentence(err)).toBe(SENTENCE);
    const descriptions = toastSpy.mock.calls.map((c) => c[0]?.description);
    expect(descriptions).toContain(SENTENCE);
  });

  it("properties: the toast carries the server's sentence", async () => {
    const err = await runHook(useCreateProperty as never, { apn: "1", county: "X", state: "TX", sizeAcres: "1" });
    expect(serverSentence(err)).toBe(SENTENCE);
    expect(toastSpy.mock.calls.map((c) => c[0]?.description)).toContain(SENTENCE);
  });

  it("deals: the toast carries the server's sentence", async () => {
    const err = await runHook(useCreateDeal as never, { propertyId: 1, type: "acquisition" });
    expect(serverSentence(err)).toBe(SENTENCE);
    expect(toastSpy.mock.calls.map((c) => c[0]?.description)).toContain(SENTENCE);
  });

  it("payments: the refusal the dialog receives reads as the server's sentence", async () => {
    const err = await runHook(useRecordPayment as never, { noteId: 1, amount: "5", paymentMethod: "ach" });
    expect(refusalMessage(err)).toBe(SENTENCE);
  });

  it("a server fault is ours to apologise for, not to quote", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ message: "ECONNRESET at pg pool" }), { status: 500, headers: { "Content-Type": "application/json" } }));
    const err = await runHook(useCreateLead as never, { firstName: "A", lastName: "B", status: "new" });
    expect(serverSentence(err)).toBeNull();
    expect(refusalMessage(err)).not.toMatch(/ECONNRESET/);
  });
});
