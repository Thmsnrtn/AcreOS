/**
 * The product was renamed, twice. Nothing a person reads may say either earlier name.
 *
 * Rewritten 2026-12-24: the current name is RangeMeridian, and the second name is
 * refused exactly as the first one is.
 *
 * WHAT IT READS. Every source and static file under ROOTS, through a parser
 * (tests/helpers/readableText.ts): string literals, whole template strings, JSX
 * text, attributes, JSON values, page text and markup attributes. Comments,
 * import paths and user-agent strings are not text a person reads.
 *
 * WHAT IS NOT THE NAME. MACHINE_FORMS lists the shapes that only machines read
 * (addresses, headers, storage keys, metric names, repository paths). They are
 * cut out of the text before it is searched, so a sentence next to one is
 * still read.
 *
 * WHAT IS LEFT. ALLOWED, each with its reason. A permanent entry that stops
 * matching fails the test, so the list can only shrink.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { readableTextOf, type ReadableText } from "../helpers/readableText";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const REPO = path.join(__dirname, "..", "..");

/** Every place customer-facing text lives, with the fewest files each may hold. */
const ROOTS: Array<{ root: string; files: RegExp; atLeast: number }> = [
  { root: "client/src", files: /\.(tsx?|json|html|svg)$/, atLeast: 1000 },
  { root: "client/public", files: /\.(html|js|json|svg|txt|xml)$/, atLeast: 20 },
  { root: "client/index.html", files: /\.html$/, atLeast: 1 },
  { root: "client/founder.html", files: /\.html$/, atLeast: 1 },
  { root: "server", files: /\.(tsx?|json|md|html)$/, atLeast: 1700 },
  { root: "shared", files: /\.(tsx?|json)$/, atLeast: 350 },
  { root: "packages", files: /\.(tsx?|json|md)$/, atLeast: 4 },
  { root: "apps", files: /\.(tsx?|json)$/, atLeast: 5 },
  { root: "script", files: /\.(ts|mjs)$/, atLeast: 2 },
  { root: "evals", files: /\.(ts|mjs|json|md)$/, atLeast: 10 },
  { root: "content", files: /\.(md|json)$/, atLeast: 25 },
  { root: "docs/design", files: /\.md$/, atLeast: 4 },
  { root: "docs/voice.md", files: /\.md$/, atLeast: 1 },
  { root: "README.md", files: /\.md$/, atLeast: 1 },
  { root: "CLAUDE.md", files: /\.md$/, atLeast: 1 },
  { root: "NATIVE_APPS.md", files: /\.md$/, atLeast: 1 },
  { root: "SECURITY.md", files: /\.md$/, atLeast: 1 },
  { root: "capacitor.config.ts", files: /\.ts$/, atLeast: 1 },
  { root: "ios/App/App/Info.plist", files: /\.plist$/, atLeast: 1 },
  { root: "android/app/src/main/res/values", files: /\.xml$/, atLeast: 2 },
  { root: "src-tauri/tauri.conf.json", files: /\.json$/, atLeast: 1 },
  { root: "src-tauri/Cargo.toml", files: /\.toml$/, atLeast: 1 },
  { root: "src-tauri/src", files: /\.rs$/, atLeast: 1 },
  // Scripts whose output a customer, a buyer or a search engine reads.
  { root: "scripts/generate-llms-txt.mjs", files: /\.mjs$/, atLeast: 1 },
  { root: "scripts/generate-county-pages.mjs", files: /\.mjs$/, atLeast: 1 },
  { root: "scripts/uptime-probe.sh", files: /\.sh$/, atLeast: 1 },
  { root: "scripts/resolver-dispositions.json", files: /\.json$/, atLeast: 1 },
  { root: "scripts/setup-stripe-subscription-products.ts", files: /\.ts$/, atLeast: 1 },
];

/** Tests and build output are not shipped to anyone. */
const NOT_SHIPPED = /(^|\/)(node_modules|dist|build|target|Pods)(\/|$)|\.test\.tsx?$|\.d\.ts$/;

/** Shapes only a machine reads. Cut out before the search. */
const MACHINE_FORMS: Array<[RegExp, string]> = [
  [/[\w.+-]*@?[\w.-]*\bacreos\.(io|com|test|fly\.dev|internal|substack\.com)\b/gi, "an address; the main address changes on its own switch"],
  [/@acreos\//g, "package scope"],
  [/\bx-acreos-[a-z-]+/gi, "request header"],
  [/\bAcreOS-(Event-Id|Event-Type|Signature)\b/g, "webhook header customers already check"],
  [/\bAcreOS-DataBot\b/g, "user agent"],
  [/(github\.com\/)?\b(Thmsnrtn|AcreOS)\/AcreOS\b/gi, "source repository"],
  [/[\w/.-]*(\/|-)AcreOS(\/|-)[\w/.-]*/g, "path on a developer machine"],
  [/\w*ACREOS_\w+/g, "environment variable or template marker"],
  [/\bacreOS[A-Z_]\w*|\bacreOs[A-Z]\w*|\bAcreOS[A-Z]\w+/g, "code identifier"],
  [/\brelevanceToAcreOS\b/g, "field name in a stored model answer"],
  [/(?<![\w-])-a acreos\b|\bapp acreos\b|\bfly app acreos\b/g, "hosting app name"],
  [/\b(you|tom|acme|owner)\/acreos\b/g, "example repository"],
  [/'acreos'/g, "a slug quoted in setup instructions"],
];

/** A file a person downloads and sees in their folder is read, whatever its case. */
const DOWNLOAD_NAME = /\b(?:acreos|eighty-?chains)-[^\s"/]*\.(csv|zip|json|md|pdf|iif|xlsx|docx)\b/i;

/** Lower-case names joined to something else: storage keys, metrics, buckets, slugs, cache names. */
const MACHINE_COMPOUND = /[\w.:/$={}-]*[\w}][-_.:/=]acreos(?![\w-]* )[\w.:/${}-]*|\bacreos[-_.:/][\w.:/${}-]+/g;

const FIRST_NAME = /acre[\s-]?os(?![a-z])/i;
/** Joined, spaced, hyphenated, URL-encoded or in digits. No machine uses this one, so no shape is cut out. */
const SECOND_NAME = /\b(?:eighty|80)(?:[\s_-]|%20|&nbsp;)*chains\b/i;
/** Ways the current name must not be written. */
const WRONG_NEW_NAME = /\brange[\s-]*meridian\b/i;
const RIGHT_OR_MACHINE = /\bRangeMeridian\b|\bRANGEMERIDIAN\b|\brangemeridian\b/g;
const misspelled = (text: string) => WRONG_NEW_NAME.test(text.replace(RIGHT_OR_MACHINE, " "));

/**
 * "Land Investor OS": a product label ending the way the earlier name did.
 * A capitalised word, a slotted-in value, or one of our own kinds of customer
 * before "OS". Device systems are not ours, "Founder OS" is a term in the
 * architecture register that no customer is shown, and "The Operating System"
 * spelled out is a description, not a label.
 */
const OS_LABEL =
  /(?:\b(?!(?:Mac|iPhone|CPU|Founder|The|Your)\b)[A-Z][\w-]*|\$\{\}|\b(?:investors?|investing|originators?|servicers?|wholesalers?|subdividers?|flippers?|flip|landlords?|land|note|property|estate))\s+OS\b/;

/** The text, when it names the product an old way; otherwise null. */
function oldNameIn(unit: ReadableText): string | null {
  if (SECOND_NAME.test(unit.text)) return unit.text;
  if (!/acre/i.test(unit.text)) return null;
  if (DOWNLOAD_NAME.test(unit.text)) return unit.text;
  // One lower-case word with no spaces is a slug, a key prefix or a cache name.
  if (unit.shape !== "prose" && unit.shape !== "markup" && /^[^\sA-Z]*$/.test(unit.text)) return null;
  let text = unit.text;
  for (const [form] of MACHINE_FORMS) text = text.replace(form, " ");
  text = text.replace(MACHINE_COMPOUND, " ");
  return FIRST_NAME.test(text) ? unit.text : null;
}

interface Allowed {
  file: RegExp;
  /** Only text containing this; every text in the file when absent. */
  has?: string;
  why: string;
}

const LEGAL = "legal text a customer agrees to; changes when the founder approves the wording";
const STATEMENT = "a legal, privacy or renewal statement made in the product's name; changes with the legal text";
const CONSENT = "consent wording stored as evidence with its version; changes with the legal text";

const ALLOWED: Allowed[] = [
  { file: /^client\/src\/legal\/|^client\/src\/lib\/legal-entity\.ts$/, why: LEGAL },
  { file: /^client\/src\/pages\/terms-history\.tsx$/, why: "record of what each version of the terms said" },
  { file: /^client\/src\/pages\/terms\.tsx$/, why: LEGAL },
  { file: /^client\/src\/pages\/privacy\.tsx$/, why: LEGAL },
  { file: /^client\/src\/pages\/sub-processors\.tsx$/, has: "Data Processing Addendum (DPA) with", why: LEGAL },
  { file: /^server\/services\/contracts\/contractAssembly\.ts$/, has: "is not a party to this", why: LEGAL },
  { file: /^server\/routes-deal-rooms\.ts$/, has: "Marketplace Seller", why: LEGAL },
  { file: /^client\/src\/pages\/investor-directory\.tsx$/, has: "Marketplace Terms of Service", why: LEGAL },
  { file: /^client\/src\/components\/sign\/EsignConsentDialog\.tsx$/, why: CONSENT },
  { file: /^client\/src\/pages\/fcra-substantive-form\.tsx$/, has: "obtained through AcreOS triggers", why: CONSENT },
  { file: /^client\/src\/pages\/fcra-substantive-form\.tsx$/, has: "I understand AcreOS retains audit metadata", why: CONSENT },
  { file: /^shared\/billing\/autoRenewalTerms\.ts$/, why: CONSENT },
  { file: /^server\/services\/legalDisclaimers\.ts$/, why: STATEMENT },
  { file: /^server\/services\/tcpaCompliance\.ts$/, has: "The carrier treats YES as re-subscribe", why: STATEMENT },
  { file: /^client\/src\/components\/tcpa-compliance-banner\.tsx$/, has: "automatically suppresses contacts", why: STATEMENT },
  { file: /^client\/src\/pages\/privacy-settings\.tsx$/, why: STATEMENT },
  { file: /^client\/src\/components\/borrower\/DataRetentionLetter\.tsx$/, has: "erasure requests from borrowers", why: STATEMENT },
  { file: /^shared\/privacy\/(borrowerErasureLetter|dsarIdentityPosture)\.ts$/, why: STATEMENT },
  { file: /^shared\/schema\/comms-email\.ts$/, has: "Powered by AcreOS", why: "column default already in the database; inserts pass the new text and reads show it" },
  { file: /^server\/utils\/storedProductName\.ts$/, why: "the exact stored texts it replaces on read" },
  { file: /^shared\/governance\/constitution\.ts$/, has: "to run ads for this AcreOS only", why: "the founder's own words, quoted" },
];

const WRONG_NEW_NAME_ALLOWED = /^docs\/voice\.md$/; // lists the spellings it forbids

function filesUnder(root: string, wanted: RegExp): string[] {
  const start = path.join(REPO, root);
  if (!fs.existsSync(start)) return [];
  if (fs.statSync(start).isFile()) return [root];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(REPO, full).split(path.sep).join("/");
      if (NOT_SHIPPED.test(rel)) continue;
      if (e.isDirectory()) walk(full);
      else if (wanted.test(e.name)) out.push(rel);
    }
  };
  walk(start);
  return out;
}

const population = ROOTS.map((r) => ({ ...r, found: filesUnder(r.root, r.files) }));

const scan = (() => {
  const hits: Array<{ file: string; line: number; text: string }> = [];
  const wrongSpelling: string[] = [];
  const osLabels: string[] = [];
  const unread: string[] = [];
  let units = 0;
  for (const { found } of population) {
    for (const file of found) {
      const source = fs.readFileSync(path.join(REPO, file), "utf8");
      const { units: texts, parsed } = readableTextOf(file, source);
      if (!parsed) unread.push(file);
      units += texts.length;
      for (const unit of texts) {
        if (oldNameIn(unit)) hits.push({ file, line: unit.line, text: unit.text });
        if (OS_LABEL.test(unit.text)) osLabels.push(`${file}:${unit.line}: ${unit.text.trim().slice(0, 140)}`);
        if (misspelled(unit.text) && !WRONG_NEW_NAME_ALLOWED.test(file)) wrongSpelling.push(`${file}:${unit.line}: ${unit.text.trim().slice(0, 140)}`);
      }
    }
  }
  return { hits, wrongSpelling, osLabels, unread, units };
})();

const flat = (s: string) => s.replace(/\s+/g, " ");
const allowedBy = (h: { file: string; text: string }) => ALLOWED.find((a) => a.file.test(h.file) && (!a.has || flat(h.text).includes(a.has)));

describe("the earlier product name stays gone", () => {
  it("reads every root it claims to read", () => {
    const short = population.filter((r) => r.found.length < r.atLeast).map((r) => `${r.root}: ${r.found.length} files, expected at least ${r.atLeast}`);
    expect(short, "a root shrank or its pattern stopped matching; the search would pass over nothing").toEqual([]);
    expect(scan.units, "the parser hands over far fewer texts than the product has").toBeGreaterThan(300_000);
  });

  it("could parse every file", () => {
    expect(scan.unread, "a file no parser could read is a file nobody searched").toEqual([]);
  });

  it("no text a person reads says it", () => {
    const left = scan.hits.filter((h) => !allowedBy(h)).map((h) => `${h.file}:${h.line}: ${flat(h.text).trim().slice(0, 160)}`);
    expect(left, "Write “RangeMeridian”. If only a machine reads it, add its shape to MACHINE_FORMS with the reason.").toEqual([]);
  });

  it("every standing exception is still needed", () => {
    const idle = ALLOWED.filter((a) => !scan.hits.some((h) => a.file.test(h.file) && (!a.has || flat(h.text).includes(a.has))));
    expect(idle.map((a) => `${a.file} ${a.has ?? ""}`), "remove the exception").toEqual([]);
  });

  it("no product label ends in OS", () => {
    expect(scan.osLabels, "say who it is for in plain words: “For land investors”").toEqual([]);
  });

  it("the current name is spelled one way", () => {
    expect(scan.wrongSpelling).toEqual([]);
  });
});

describe("the search sees each shape it relies on", () => {
  const finds = (file: string, source: string) => {
    const r = readableTextOf(file, source);
    expect(r.parsed, `${file} did not parse`).toBe(true);
    return r.units.filter((u) => oldNameIn(u)).map((u) => u.shape);
  };

  it.each<[string, string, string, string]>([
    ["a string literal", "a.ts", `export const t = "Welcome to AcreOS";`, "literal"],
    ["another letter case", "a.ts", `export const t = "WELCOME TO ACREOS TODAY";`, "literal"],
    ["lower case in a sentence", "a.ts", `export const t = "sign in to acreos today";`, "literal"],
    ["two words", "a.ts", `export const t = "Welcome to Acre OS";`, "literal"],
    ["a plain template", "a.ts", "export const t = `Welcome to AcreOS`;", "template"],
    ["a template with values", "a.ts", "export const t = (n: string) => `Hi ${n}, AcreOS here`;", "template"],
    ["a template inside a template", "a.ts", "export const t = (n: string) => `Hi ${n ? `from AcreOS` : ``}`;", "template"],
    ["text after a line break escape", "a.ts", `export const t = "Best,\\nAcreOS Team";`, "literal"],
    ["JSX text", "a.tsx", `export const T = () => <p>\n  Back to AcreOS\n</p>;`, "jsx-text"],
    ["a JSX attribute", "a.tsx", `export const T = () => <a aria-label="AcreOS home" href="/" />;`, "attribute"],
    ["an attribute given as an expression", "a.tsx", `export const T = () => <a aria-label={"AcreOS home"} href="/" />;`, "literal"],
    ["JSX in a .ts file", "a.ts", `export const T = () => <p>AcreOS</p>;`, "jsx-text"],
    ["a name beside an address", "a.ts", `export const t = "AcreOS (acreos.io)";`, "literal"],
    ["a downloaded file's name", "a.ts", "export const t = (d: string) => `acreos-export-${d}.csv`;", "template"],
    ["a JSON value", "a.json", `{ "a": [{ "name": "AcreOS" }] }`, "json"],
    ["page text", "a.html", `<html><title>AcreOS</title></html>`, "markup"],
    ["a page attribute", "a.html", `<meta name="application-name" content="AcreOS" />`, "markup"],
    ["structured data in a page", "a.html", `<script type="application/ld+json">{"name":"AcreOS"}</script>`, "markup"],
    ["an inline script's text", "a.html", `<script>document.title = "AcreOS";</script>`, "literal"],
    ["text after a style element inside another", "a.html", `<style>a<style>b</style>AcreOS`, "markup"],
    ["a second script, in capitals", "a.html", `<script>var a = 1;</script><SCRIPT type="module">document.title = "AcreOS";</SCRIPT >`, "literal"],
    ["text after a style element that never closes", "a.html", `<style>p { color: red }\nAcreOS`, "markup"],
    ["an element whose name only starts like style", "a.html", `<styled-box>AcreOS</styled-box>`, "markup"],
    ["an SVG label", "a.svg", `<svg aria-label="AcreOS"><path d="M0 0"/></svg>`, "markup"],
    ["SVG text", "a.svg", `<svg><text>AcreOS</text></svg>`, "markup"],
    ["a phone permission string", "a.plist", `<string>AcreOS uses your camera.</string>`, "markup"],
    ["a message in a shell script", "a.sh", `page "AcreOS is down"`, "prose"],
    ["Markdown", "a.md", `# AcreOS guide`, "prose"],
    ["plain text", "a.txt", `AcreOS for assistants`, "prose"],
    ["a desktop shell setting", "a.toml", `description = "AcreOS"`, "prose"],
    ["the second name", "a.ts", `export const t = "Welcome to Eighty Chains";`, "literal"],
    ["the second name in capitals", "a.ts", `export const t = "EIGHTY CHAINS' OWN";`, "literal"],
    ["the second name over a line break", "a.tsx", `export const T = () => <p>Back to Eighty\n  Chains</p>;`, "jsx-text"],
    ["the second name in a mail link", "a.ts", `export const t = "mailto:a@b.c?subject=Eighty%20Chains%20tier";`, "literal"],
    ["the second name as a file", "a.ts", "export const t = (d: string) => `eighty-chains-export-${d}.csv`;", "template"],
    ["the second name as an address", "a.ts", `export const t = "https://eightychains.com/terms";`, "literal"],
    ["the second name in digits", "a.md", `# 80 Chains guide`, "prose"],
  ])("%s", (_name, file, source, shape) => {
    expect(finds(file, source)).toEqual([shape]);
  });

  it.each<[string, string, string]>([
    ["comments in code", "a.ts", `// AcreOS\n/* AcreOS */ export const t = 1;`],
    ["a JSX comment", "a.tsx", `export const T = () => <p>{/* AcreOS */}ok</p>;`],
    ["comments in a page and its script", "a.html", `<!-- AcreOS --><script>/* AcreOS */ var a = 1; // AcreOS\n</script>`],
    ["a stylesheet", "a.html", `<STYLE media="all">.AcreOS { color: red }</STYLE\n><p>ok</p>`],
    ["a shell comment", "a.sh", `# AcreOS\necho ok`],
    ["a comment in Markdown", "a.md", `<!-- AcreOS -->\n# Guide`],
    ["import paths and identifiers", "a.ts", `import { AcreosLogo } from "@acreos/AcreOS"; export const acreOS = AcreosLogo;`],
    ["a user agent", "a.ts", `export const h = { "User-Agent": "AcreOS Real Estate Platform (a@b.c)" };`],
    ["headers, keys and addresses", "a.ts", `export const t = ["X-AcreOS-Signature", "acreos-theme", "acreos:scroll:", "acreos_jobs_total", "https://acreos.io/terms", "acreos"];`],
  ])("and leaves %s alone", (_name, file, source) => {
    expect(finds(file, source)).toEqual([]);
  });

  it("knows the current name from its misspellings", () => {
    for (const wrong of ["Range Meridian", "range-meridian", "Rangemeridian", "Range\n  Meridian"]) expect(misspelled(`Open ${wrong} now`), wrong).toBe(true);
    for (const right of ["RangeMeridian", "RANGEMERIDIAN'S", "https://rangemeridian.com", "com.rangemeridian.app", "the Meridian colorway"]) expect(misspelled(`Open ${right} now`), right).toBe(false);
  });

  it("says so when a file cannot be parsed", () => {
    expect(readableTextOf("a.ts", `export const = "AcreOS`).parsed).toBe(false);
    expect(readableTextOf("a.json", `{ "a": `).parsed).toBe(false);
  });

  it("tells an OS label from a device's system", () => {
    for (const label of ["Land Investor OS", "RangeMeridian — Land Investor OS", "Fix-and-Flip OS", "Landlord OS", "the land investing OS", "${} OS", "Rental OS for owners"]) {
      expect(OS_LABEL.test(label), label).toBe(true);
    }
    for (const other of ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5)", "Macintosh; Intel Mac OS X 10_15_7", "iOS and macOS", "follows the OS live", "The operating system for property investors", "For land investors"]) {
      expect(OS_LABEL.test(other), other).toBe(false);
    }
  });
});
