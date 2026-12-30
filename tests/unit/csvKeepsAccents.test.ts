/**
 * An imported name keeps its accents, whatever encoding the spreadsheet saved.
 *
 * Excel on Windows saves "CSV (Comma delimited)" in windows-1252. Every import
 * read the file as UTF-8, so "Peña" was stored with a replacement character and
 * then printed on letters. When the accent came in the first 512 bytes the
 * server refused the file instead: "Unable to determine file type".
 *
 * The rule itself, the server's import routes with the real upload middleware,
 * and every place in the code that turns a picked file into text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripComments } from "../helpers/stripComments";
import { decodeCsvText } from "../../shared/csv/decodeCsvText";
import { detectMimeFromBuffer } from "../../server/middleware/fileUploadSecurity";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({ parsed: [] as string[] }));
type Next = () => void;
const pass = (_q: unknown, _s: unknown, n: Next) => n();
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: Next) => { req.user = { id: "u1" }; n(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: Next) => { req.organization = { id: 7, subscriptionTier: "pro" }; n(); },
}));
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<typeof import("../../server/utils/permissions")>()),
  requirePermission: () => pass,
}));
vi.mock("../../server/middleware/roleScope", async (orig) => ({
  ...(await orig<typeof import("../../server/middleware/roleScope")>()),
  requireRoleScope: () => pass,
}));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/db", () => ({ db: {} }));
// The text the parser is given is the property; what the import then does with it is not.
vi.mock("../../server/services/importExport", async (orig) => ({
  ...(await orig<typeof import("../../server/services/importExport")>()),
  parseCSV: (s: string) => { h.parsed.push(s); throw new Error("stop here"); },
}));

/** What each program writes for the same sheet. */
const SHEET = "owner,apn\nPeña – “Ünal”,1\n";
const CP1252 = Uint8Array.from([...SHEET].map((c) => ({ "–": 0x96, "“": 0x93, "”": 0x94 })[c] ?? c.charCodeAt(0)));
const UTF8 = new TextEncoder().encode(SHEET);
const UTF16 = Uint8Array.from([0xff, 0xfe, ...[...SHEET].flatMap((c) => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8])]);

describe("the rule", () => {
  it.each([
    ["Excel's CSV (windows-1252)", CP1252],
    ["UTF-8", UTF8],
    ["UTF-8 with a byte-order mark", Uint8Array.from([0xef, 0xbb, 0xbf, ...UTF8])],
    ["Excel's Unicode Text (UTF-16)", UTF16],
  ])("%s", (_what, bytes) => {
    expect(decodeCsvText(bytes)).toBe(SHEET);
  });

  it("one damaged byte in a UTF-8 file costs that character only", () => {
    const text = decodeCsvText(Uint8Array.from([...UTF8, 0xc3, 0x0a]));
    expect(text.startsWith(SHEET)).toBe(true);
    expect(text.slice(SHEET.length)).toBe("\uFFFD\n");
  });
});

describe("the upload check", () => {
  it("takes all three as text, and still refuses what is not", () => {
    for (const bytes of [CP1252, UTF8, UTF16]) expect(detectMimeFromBuffer(Buffer.from(bytes))?.category).toBe("text");
    // Control characters, a byte windows-1252 leaves undefined, and an ELF program.
    for (const bytes of [[0xe9, 0x00, 0x41], [0xe9, 0x81, 0x41], [0xff, 0xfe, 0x01, 0x00], [0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0xe9]]) {
      expect(detectMimeFromBuffer(Buffer.from(bytes)), bytes.join()).toBeNull();
    }
  });
});

beforeEach(() => { h.parsed.length = 0; });

describe("the import routes give the parser what was typed", () => {
  const app = express();
  app.use(express.json());
  const ready = (async () => {
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    (await import("../../server/routes-properties")).registerPropertyRoutes(app);
    (await import("../../server/routes-import-export")).registerImportExportRoutes(app);
  })();

  it.each([
    "/api/leads/import", "/api/leads/import/preview",
    "/api/properties/import", "/api/properties/import/preview",
    "/api/import/leads", "/api/import/leads/preview", "/api/import/notes",
  ])("%s", async (url) => {
    await ready;
    const res = await request(app).post(url).field("intent", "originated").attach("file", Buffer.from(CP1252), { filename: "book.csv", contentType: "text/csv" });
    expect(h.parsed, `${res.status} ${JSON.stringify(res.body)}`).toEqual([SHEET]);
  });
});

describe("population: every picked file read as text", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const sources = ["client/src", "server", "shared"].flatMap((dir) =>
    fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !f.includes(".test."))
      .map((f) => ({ f: `${dir}/${f}`, src: stripComments(fs.readFileSync(path.join(ROOT, dir, f), "utf8")) })));
  const using = (re: RegExp) => sources.filter(({ src }) => re.test(src)).map(({ f }) => f).sort();

  it("goes through the one rule", () => {
    expect(sources.length).toBeGreaterThan(1500);
    // A file in the browser: only through readCsvFile.
    expect(using(/\.readAsText\(/)).toEqual([]);
    expect(using(/\b(?:f|file|upload|blob)\.text\(\)/i)).toEqual([]);
    expect(using(/\breadCsvFile\(/)).toEqual([
      "client/src/components/leads/CsvImportSheet.tsx",
      "client/src/components/notes-import-dialog.tsx",
      "client/src/components/notes/NoteTapeImport.tsx",
      "client/src/components/rentals/bookings-tools.tsx",
      "client/src/components/tax-delinquent-importer.tsx",
      "client/src/components/tax/ImportCertificatesDialog.tsx",
      "client/src/pages/auction-worksheet.tsx",
      "shared/csv/decodeCsvText.ts",
    ]);
    // An upload on the server: only through decodeCsvText.
    expect(using(/\b(?:file\.buffer|payload)\.toString\(/)).toEqual([]);
    expect(using(/\bdecodeCsvText\(/)).toEqual([
      "server/ai/paxAttachments.ts",
      "server/routes-import-export.ts",
      "server/routes-leads.ts",
      "server/routes-properties.ts",
      "server/services/migrationJobs.ts",
      "shared/csv/decodeCsvText.ts",
    ]);
  });
});
