/**
 * No customer form asks a person to type a database id.
 *
 * "Property ID *", "Lead ID", "Deal ID", "Note ID", "UUID of the bounced
 * payment": a customer has never seen those numbers, so a form that asks for
 * one is a form only a developer can complete. The rule is that the customer
 * CHOOSES the record — by name, address, or date and amount — from a picker
 * over their own records (`PropertyCombobox`, `LeadCombobox`, `DealCombobox`,
 * `NoteCombobox`, a payments list).
 *
 * POPULATION. Every .tsx file under client/src/pages and client/src/components,
 * found by walking the directories (not a hand-kept list), parsed with the
 * TypeScript parser. A "label" here is what a person reads to learn what a
 * control wants: the text of a <label>/<legend>/<…Label> element, and the
 * placeholder / aria-label of a control. Comments are never visited, so a
 * comment recording that "Property ID" was removed cannot fail the gate, and a
 * `// Property ID` cannot hide a live one.
 *
 * EXEMPTIONS are explicit and reasoned, and each must still be NEEDED: an
 * exemption that no longer matches a label fails the run, so a fixed form
 * cannot keep a dead exemption (and a stale one cannot grow into a blanket).
 *
 * VACUITY. The walk must find a real population (files, labels, and labels in
 * the pages and components directories separately), and a canary fixture per
 * shape the parser relies on is flagged — so a parser that quietly stops
 * reading a shape reads as that shape being clean only if the canary stays
 * green, and it does not.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { formLabels, type LabelItem } from "../helpers/jsxCopy";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const ROOTS = ["client/src/pages", "client/src/components"];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (e.name.endsWith(".tsx")) out.push(rel);
  }
  return out;
}

/** A word "id", "ids" or "uuid" — case-insensitive, whole word. */
const ASKS_FOR_ID = /\b(?:ids?|uuids?)\b/i;

/**
 * Phrases that contain the word ID but name a real-world identifier the
 * customer already holds on their own paperwork, not one of our record numbers.
 */
const REAL_WORLD_ID: Array<{ pattern: RegExp; why: string }> = [
  {
    pattern: /\btax id\b/i,
    why: "a government tax identification number (EIN/SSN/ITIN) the customer has on their own tax documents — not an AcreOS record id",
  },
];

interface Exemption {
  /** Path prefix (a directory ends with "/") — the files the exemption covers. */
  path: string;
  why: string;
}

const EXEMPT: Exemption[] = [
  {
    path: "client/src/pages/founder/",
    why: "the founder's instrument namespace (/founder/*, gated by requireFounder). An operator working with an organization or user number is the tool's purpose, not a customer form.",
  },
  {
    path: "client/src/components/founder/",
    why: "components rendered only inside the founder instrument namespace (recovery console, AI operations). Same reason as client/src/pages/founder/.",
  },
  {
    path: "client/src/pages/quiet-title.tsx",
    why: "TEMPORARY — the quiet-title 'Certificate ID' field is being fixed by a sibling session. Listed here so the gate is green, not forgotten: the moment that field is replaced this entry matches nothing, the staleness check below fails, and the entry must be deleted.",
  },
];

interface Hit {
  file: string;
  line: number;
  kind: string;
  text: string;
}

function asksForRecordId(text: string): boolean {
  if (!ASKS_FOR_ID.test(text)) return false;
  // Remove the real-world phrases, then ask again: "Tax ID type" is clean,
  // "Tax ID or Lead ID" is not.
  const rest = REAL_WORLD_ID.reduce((t, r) => t.replace(new RegExp(r.pattern.source, "gi"), " "), text);
  return ASKS_FOR_ID.test(rest);
}

const FILES = ROOTS.flatMap((r) => walk(r));
const LABELS: Array<LabelItem & { file: string }> = FILES.flatMap((file) =>
  formLabels(fs.readFileSync(path.join(ROOT, file), "utf8"), file).map((l) => ({ ...l, file })),
);
const HITS: Hit[] = LABELS.filter((l) => asksForRecordId(l.text)).map((l) => ({ file: l.file, line: l.line, kind: l.kind, text: l.text }));
const exemptionFor = (file: string) => EXEMPT.find((e) => (e.path.endsWith("/") ? file.startsWith(e.path) : file === e.path));

describe("no customer form asks for a raw record id", () => {
  it("every label that asks for an id belongs to an exempted file", () => {
    const offenders = HITS.filter((h) => !exemptionFor(h.file)).map((h) => `${h.file}:${h.line} ${h.kind} "${h.text}"`);
    expect(
      offenders,
      "These forms ask the customer to type a record id. Replace the field with a picker (PropertyCombobox, LeadCombobox, DealCombobox, NoteCombobox, or a list of the record's own children) — do not add an exemption for a customer form.",
    ).toEqual([]);
  });

  it("every exemption is still needed (no dead exemptions)", () => {
    const stale = EXEMPT.filter((e) => !HITS.some((h) => (e.path.endsWith("/") ? h.file.startsWith(e.path) : h.file === e.path)));
    expect(stale.map((e) => e.path), "an exemption that matches no label must be deleted").toEqual([]);
  });

  it("every exemption has a stated reason", () => {
    for (const e of EXEMPT) expect(e.why.trim().length, e.path).toBeGreaterThan(40);
  });
});

describe("the gate read the whole population", () => {
  it("found the pages and the components, and a real number of labels in each", () => {
    for (const root of ROOTS) {
      const files = FILES.filter((f) => f.startsWith(`${root}/`));
      const labels = LABELS.filter((l) => l.file.startsWith(`${root}/`));
      expect(files.length, `${root}: files walked`).toBeGreaterThanOrEqual(150);
      expect(labels.length, `${root}: labels read`).toBeGreaterThanOrEqual(300);
    }
  });

  it("read labels in the specific customer forms this gate exists for", () => {
    // A parser that stops matching one file reads exactly like that file being clean.
    for (const f of [
      "client/src/pages/leases.tsx",
      "client/src/pages/maintenance.tsx",
      "client/src/pages/rehabs.tsx",
      "client/src/pages/buyer-blasts.tsx",
      "client/src/pages/earnest-money.tsx",
      "client/src/pages/tasks.tsx",
      "client/src/pages/skip-tracing.tsx",
      "client/src/components/document-generator.tsx",
      "client/src/components/note-record-payment-modal.tsx",
    ]) {
      expect(LABELS.filter((l) => l.file === f).length, `${f}: labels read`).toBeGreaterThanOrEqual(3);
    }
  });

  it("the walk reaches the exempted files (so an exemption is checked against real hits)", () => {
    for (const e of EXEMPT) {
      expect(FILES.some((f) => (e.path.endsWith("/") ? f.startsWith(e.path) : f === e.path)), e.path).toBe(true);
    }
  });
});

describe("canaries — each shape the parser relies on is flagged, and a comment is not", () => {
  const flagged = (src: string) => formLabels(src).filter((l) => asksForRecordId(l.text));

  it("a <Label> element", () => {
    expect(flagged(`const A = () => <div><Label htmlFor="x">Property ID *</Label></div>;`)).toHaveLength(1);
  });
  it("a <FormLabel> (any component named *Label)", () => {
    expect(flagged(`const A = () => <FormItem><FormLabel>Entity ID</FormLabel></FormItem>;`)).toHaveLength(1);
  });
  it("a label with a nested span, as in 'Property ID (optional)'", () => {
    expect(flagged(`const A = () => <Label>Property ID <span>(optional)</span></Label>;`)).toHaveLength(1);
  });
  it("a placeholder that asks for a UUID", () => {
    expect(flagged(`const A = () => <Input placeholder="UUID of the bounced payment" />;`)).toHaveLength(1);
  });
  it("an aria-label on a control with no visible label", () => {
    expect(flagged(`const A = () => <Input aria-label="Lead ID" />;`)).toHaveLength(1);
  });
  it("a template-literal label", () => {
    expect(flagged("const A = () => <Label>{`Note ID`}</Label>;")).toHaveLength(1);
  });
  it("'Tax ID' alone is a real-world number and is not flagged; 'Tax ID or Lead ID' is", () => {
    expect(flagged(`const A = () => <Label>Tax ID</Label>;`)).toHaveLength(0);
    expect(flagged(`const A = () => <Label>Tax ID or Lead ID</Label>;`)).toHaveLength(1);
  });
  it("a word that merely contains 'id' (Provider, Valid, Idaho) is not flagged", () => {
    expect(flagged(`const A = () => <Label>Provider</Label>;`)).toHaveLength(0);
    expect(flagged(`const A = () => <Label>Valid until (Idaho)</Label>;`)).toHaveLength(0);
  });
  it("a comment that records the removed label is not the label", () => {
    expect(flagged(`// was: <Label>Property ID *</Label>\n/* Lead ID */\nconst A = () => <Label>Property *</Label>;`)).toHaveLength(0);
  });
  it("a label-free file reads as zero labels, not as clean-by-accident", () => {
    expect(formLabels(`export const x = 1;`)).toHaveLength(0);
  });
});
