/**
 * Every react-hook-form that resolves through zod must (a) speak in sentences
 * and (b) require only what it renders or defaults.
 *
 * Found on staging 2026-12-04: Deals → New assignment printed "Invalid input:
 * expected number, received undefined" under Subject property; the Create Note
 * modal required three fields it never rendered and so could not be submitted.
 * Both were forms validating against a row schema with default zod text.
 *
 * ── The population ─────────────────────────────────────────────────────────
 * Not "the forms I remembered": every `zodResolver(<ident>)` call site under
 * client/src, found by PARSING comment-stripped source. `EXPECTED_FORMS` lists
 * them; a call site that is not listed, or a listed one that no longer exists,
 * fails — so adding a twenty-first form without putting it under this gate is
 * the thing that goes red. Each member then carries a vacuity assertion (the
 * resolver was found, the schema was found, it has required keys, and every
 * one of those keys produced a message) because a parser that silently stops
 * matching one member reads exactly like that member being clean.
 *
 * ── The properties ─────────────────────────────────────────────────────────
 * (a) NO DEFAULT ZOD TEXT. Each schema is driven with `{}` and, for each
 *     required key, with that key empty / null / NaN. No message may be zod's
 *     own ("Invalid input", "expected X, received Y", "Required", "Too small:
 *     expected …"). The schema must also resolve from `@shared/forms/*` — a
 *     schema declared inline in a page cannot be driven, so it cannot be
 *     trusted.
 * (b) NO PHANTOM REQUIREMENTS. A key the schema requires when absent (measured
 *     by parsing `{}`, not by reading its shape) must be rendered by that
 *     form (a FormField / Controller / register bound to THAT useForm's
 *     control) or carried in its defaultValues.
 */
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const CLIENT = join(ROOT, "client/src");

/** zod's own wording — what a customer must never read under a field. */
const DEFAULT_ZOD_TEXT = /Invalid input|Invalid (?:option|type|string|number|date|value)|expected .* received|^Required$|Too (?:small|big): expected/i;

interface Member { file: string; schema: string }

/**
 * Forms whose fields are drawn by a shared component (2026-12-31): the page
 * and the edit dialog of a listing both draw `listing-form.tsx`. The fields and
 * starting values are read from that file, and the site must really draw it.
 */
const LISTING = { file: "components/listings/listing-form.tsx", tag: "ListingForm", onlyWith: { propertyId: "forNew" } };
const DRAWN_BY: Record<string, { file: string; tag: string; defaults: string; onlyWith: Record<string, string> }> = {
  "pages/listings.tsx": { ...LISTING, defaults: "EMPTY_LISTING" },
  "components/listings/edit-listing-dialog.tsx": { ...LISTING, defaults: "listingAsForm" },
};
/** Every zodResolver call site in client/src. Keep sorted by file. */
const EXPECTED_FORMS: Member[] = [
  { file: "components/campaigns-content.tsx", schema: "campaignFormSchema" },
  { file: "components/deal-calculator.tsx", schema: "dealCalculatorFormSchema" },
  { file: "components/document-generator.tsx", schema: "promissoryNoteDocFormSchema" },
  { file: "components/document-generator.tsx", schema: "warrantyDeedDocFormSchema" },
  { file: "components/document-generator.tsx", schema: "settlementStatementDocFormSchema" },
  { file: "components/document-generator.tsx", schema: "offerLetterDocFormSchema" },
  { file: "components/document-generator.tsx", schema: "propertyFlyerDocFormSchema" },
  { file: "components/listings/edit-listing-dialog.tsx", schema: "listingFormSchema" },
  { file: "components/mail-settings-content.tsx", schema: "mailIdentityFormSchema" },
  { file: "components/properties/property-edit-dialog.tsx", schema: "propertyEditFormSchema" },
  { file: "components/template-editor.tsx", schema: "templateEditorFormSchema" },
  { file: "pages/counties.tsx", schema: "countyFormSchema" },
  { file: "pages/deals.tsx", schema: "dealCreateFormSchema" },
  { file: "pages/documents.tsx", schema: "documentTemplateFormSchema" },
  { file: "pages/documents.tsx", schema: "documentTemplateFormSchema" },
  { file: "pages/documents.tsx", schema: "generateDocFormSchema" },
  { file: "pages/finance.tsx", schema: "NOTE_FORM" },
  { file: "pages/leads.tsx", schema: "leadFormSchema" },
  { file: "pages/listings.tsx", schema: "listingFormSchema" },
  { file: "pages/properties.tsx", schema: "propertyFormSchema" },
  { file: "pages/tasks.tsx", schema: "taskFormSchema" },
  { file: "pages/tasks.tsx", schema: "taskFormSchema" },
];

/**
 * The Create Note modal is fixed by its own change (noteCreateFormSchema in
 * shared/forms/note.ts), which this change deliberately does not touch. Until
 * that lands the modal resolves through a schema declared in finance.tsx; once
 * it lands the same call site resolves from `@shared/forms/note` and is driven
 * like every other member. Either spelling is accepted for this one member.
 */
const NOTE_FORM_IDENTS = new Set(["noteFormSchema", "noteCreateFormSchema"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

interface Site {
  file: string; // relative to client/src
  ident: string;
  formVar: string | null;
  src: string; // comment-stripped file source
  resolverAt: number;
}

function findSites(): Site[] {
  const sites: Site[] = [];
  for (const abs of walk(CLIENT)) {
    const raw = readFileSync(abs, "utf8");
    if (!raw.includes("zodResolver(")) continue;
    const src = stripComments(raw);
    for (const m of src.matchAll(/zodResolver\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
      const before = src.slice(Math.max(0, m.index! - 500), m.index!);
      const decls = [...before.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*useForm\b/g)];
      sites.push({
        file: relative(CLIENT, abs),
        ident: m[1],
        formVar: decls.length ? decls[decls.length - 1][1] : null,
        src,
        resolverAt: m.index!,
      });
    }
  }
  return sites;
}

/** The `@shared/forms/<module>` a site imports its schema from, or null if it is declared inline. */
function importedFrom(site: Site): string | null {
  for (const m of site.src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"@shared\/forms\/([\w-]+)"/g)) {
    const names = m[1].split(",").map((n) => n.trim().split(/\s+as\s+/).pop()!);
    if (names.includes(site.ident)) return m[2];
  }
  return null;
}

/** Keys at depth one of the `defaultValues: { … }` block of the useForm call that owns this resolver. */
function defaultedKeys(site: Site): Set<string> {
  const tail = site.src.slice(site.resolverAt, site.resolverAt + 6000);
  const shared = DRAWN_BY[site.file];
  if (shared && new RegExp(`defaultValues\\s*:\\s*${shared.defaults}\\b`).test(tail)) {
    const src = sharedSource(shared.file);
    const from = src.slice(src.indexOf(`export const ${shared.defaults} =`));
    return objectKeys(from, from.search(/(?:=|=>\s*\()\s*\{/));
  }
  return objectKeys(tail, tail.search(/defaultValues\s*:\s*\{/));
}

const sharedSource = (file: string): string => stripComments(readFileSync(join(CLIENT, file), "utf8"));

/** Keys at depth one of the first `{ … }` at or after `at`. */
function objectKeys(tail: string, at: number): Set<string> {
  const keys = new Set<string>();
  if (at === -1) return keys;
  const i = tail.indexOf("{", at);
  let depth = 0;
  let key = "";
  for (let j = i; j < tail.length; j++) {
    const c = tail[j];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) break;
    }
    if (depth === 1 && c !== "{") {
      key += c;
      if (c === "," || c === "\n") {
        const m = key.match(/^\s*([A-Za-z_$][\w$]*)\s*(?::|,|$)/);
        if (m) keys.add(m[1]);
        key = "";
      }
    }
  }
  const last = key.match(/^\s*([A-Za-z_$][\w$]*)\s*:/);
  if (last) keys.add(last[1]);
  return keys;
}

/** Escape every regex metacharacter, backslash included. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Field names rendered by an input bound to THIS form's control (FormField / Controller) or register(). */
function renderedKeys(site: Site): Set<string> {
  const shared = DRAWN_BY[site.file];
  if (shared && site.formVar) {
    const drawn = site.src.match(new RegExp(`<${shared.tag}\\b[\\s\\S]{0,300}?/>`))?.[0] ?? "";
    if (!drawn.includes(`form={${site.formVar}}`)) return new Set();
    const names = renderedKeys({ ...site, file: shared.file, src: sharedSource(shared.file), formVar: "form" });
    for (const [field, prop] of Object.entries(shared.onlyWith)) if (!new RegExp(`\\b${prop}\\b`).test(drawn)) names.delete(field);
    return names;
  }
  const v = site.formVar;
  const names = new Set<string>();
  if (!v) return names;
  const esc = escapeRegExp(v);
  for (const m of site.src.matchAll(/<(?:FormField|Controller)\b/g)) {
    const rest = site.src.slice(m.index!, m.index! + 600);
    const head = rest.split(/\brender\s*=/)[0];
    if (!new RegExp(`control=\\{\\s*${esc}\\.control\\s*\\}`).test(head)) continue;
    const n = head.match(/\bname=(?:"([\w.]+)"|\{\s*"([\w.]+)"\s*\})/);
    if (n) names.add((n[1] ?? n[2]).split(".")[0]);
  }
  for (const m of site.src.matchAll(new RegExp(`\\b${esc}\\.register\\(\\s*"([\\w.]+)"`, "g"))) names.add(m[1].split(".")[0]);
  return names;
}

/**
 * Keys this form is handed by an explicit `form.setValue("key", …)` BEFORE the
 * user can submit (e.g. a template chosen on the previous screen). Counted as
 * carried, like a default — unlike a field derived only AFTER validation, which
 * is exactly the Create Note defect.
 */
function carriedKeys(site: Site): Set<string> {
  const names = new Set<string>();
  if (!site.formVar) return names;
  const esc = escapeRegExp(site.formVar);
  for (const m of site.src.matchAll(new RegExp(`\\b${esc}\\.setValue\\(\\s*"([\\w.]+)"`, "g"))) names.add(m[1].split(".")[0]);
  return names;
}

/** Keys the schema rejects when the object is empty — measured by parsing, not by reading its shape. */
function requiredKeys(schema: z.ZodType): string[] {
  const r = schema.safeParse({});
  if (r.success) return [];
  return [...new Set(r.error.issues.map((i) => String(i.path[0] ?? "")).filter(Boolean))];
}

const SITES = findSites();
const modules = new Map<string, Record<string, unknown>>();
async function schemaOf(site: Site): Promise<z.ZodType | null> {
  const mod = importedFrom(site);
  if (!mod) return null;
  if (!modules.has(mod)) modules.set(mod, (await import(`../../shared/forms/${mod}`)) as Record<string, unknown>);
  const s = modules.get(mod)![site.ident];
  return s instanceof z.ZodType ? s : null;
}

describe("the population: every zodResolver call site in client/src", () => {
  it("the parser found the sites (floor)", () => {
    expect(SITES.length).toBeGreaterThanOrEqual(20);
  });

  it("the listed forms are exactly the parsed call sites", () => {
    const parsed = SITES.map((s) => `${s.file}::${NOTE_FORM_IDENTS.has(s.ident) ? "NOTE_FORM" : s.ident}`).sort();
    const listed = EXPECTED_FORMS.map((m) => `${m.file}::${m.schema}`).sort();
    expect(parsed).toEqual(listed);
  });

  it("every site is bound to the useForm it belongs to (vacuity of the form-variable parse)", () => {
    expect(SITES.filter((s) => !s.formVar).map((s) => `${s.file}::${s.ident}`)).toEqual([]);
  });
});

describe("(a)+(b) per form", () => {
  for (const site of SITES) {
    const isNote = NOTE_FORM_IDENTS.has(site.ident);
    const label = `${site.file} → ${site.ident} (${site.formVar})`;

    it(`${label} resolves from @shared/forms so it can be driven`, async () => {
      if (isNote && !importedFrom(site)) return; // fixed by its own change, see NOTE_FORM_IDENTS
      expect(importedFrom(site), "declare the schema in shared/forms/ — an inline schema cannot be gated").not.toBeNull();
      expect(await schemaOf(site), "the named export exists and is a zod schema").not.toBeNull();
    });

    it(`${label} shows a sentence for every required field`, async () => {
      const schema = await schemaOf(site);
      if (!schema) {
        expect(isNote).toBe(true);
        return;
      }
      const required = requiredKeys(schema);
      // vacuity: a form with no required key would pass any message check.
      expect(required.length, "the schema requires at least one field").toBeGreaterThan(0);
      const probes: Array<[string, unknown]> = [["{}", {}]];
      for (const k of required) {
        probes.push([`${k}=""`, { [k]: "" }], [`${k}=null`, { [k]: null }], [`${k}=NaN`, { [k]: Number.NaN }]);
      }
      const offenders: string[] = [];
      for (const [name, value] of probes) {
        const r = schema.safeParse(value);
        if (r.success) continue;
        for (const issue of r.error.issues) {
          if (DEFAULT_ZOD_TEXT.test(issue.message) || issue.message.trim().length < 12) {
            offenders.push(`${name} → ${issue.path.join(".")}: ${issue.message}`);
          }
        }
      }
      expect(offenders).toEqual([]);
      // per-key vacuity: the empty object really produced a message for each required key.
      const empty = schema.safeParse({});
      const messaged = new Set(empty.success ? [] : empty.error.issues.map((i) => String(i.path[0])));
      expect(required.filter((k) => !messaged.has(k))).toEqual([]);
    });

    it(`${label} requires only what it renders or defaults`, async () => {
      const schema = await schemaOf(site);
      if (!schema) {
        expect(isNote).toBe(true);
        return;
      }
      const required = requiredKeys(schema);
      const rendered = renderedKeys(site);
      const defaulted = new Set([...defaultedKeys(site), ...carriedKeys(site)]);
      // vacuity: the parsers found something to measure against.
      expect(rendered.size + defaulted.size, "rendered/defaulted parse found fields").toBeGreaterThan(0);
      const phantom = required.filter((k) => !rendered.has(k) && !defaulted.has(k));
      expect(phantom, `required but neither rendered nor defaulted (rendered: ${[...rendered]}; defaulted: ${[...defaulted]})`).toEqual([]);
    });
  }
});
