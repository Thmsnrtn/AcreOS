/**
 * Minimal XLSX reader for lead imports (W5b) — the first worksheet as a header
 * row plus string cells, no dependency added.
 *
 * An .xlsx is a ZIP of XML parts (ECMA-376). This reads the ZIP through its
 * CENTRAL DIRECTORY (not the local headers: Excel, Google Sheets and
 * LibreOffice all may write a data descriptor with zero sizes in the local
 * header), inflates the four parts it needs, and walks the sheet's <row>/<c>
 * cells. Shared strings, inline strings, formula strings, booleans and numbers
 * are read; a number is returned as written in the cell (Excel stores a ZIP
 * code as a number, so "07102" arrives as "7102" — restoreZip puts the zero
 * back, as it does for CSV). Dates come through as Excel serial numbers; no
 * lead field the importer maps is a date.
 *
 * It REFUSES (throws XlsxReadError) rather than guessing: an encrypted or
 * legacy .xls file, a missing sheet, an oversize part.
 */
import zlib from "node:zlib";

export class XlsxReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XlsxReadError";
  }
}

const MAX_PART_BYTES = 64 * 1024 * 1024;
/** All inflated parts of one workbook together (a zip bomb spreads over parts). */
const MAX_TOTAL_INFLATED_BYTES = 96 * 1024 * 1024;
/**
 * Columns one sheet may use. A cell reference is attacker-controlled text: an
 * unbounded `r="AAAAAAAA1"` decoded to column 26^8 and the padding loop below
 * then tried to build a row that long (W5b audit). Excel's own limit is
 * 16,384 (XFD); no lead export comes near this one.
 */
const XLSX_MAX_COLUMNS = 1_024;

interface InflateBudget {
  left: number;
}

interface CdEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

function readCentralDirectory(buf: Buffer): Map<string, CdEntry> {
  // End of central directory: signature 0x06054b50, within the last 64 KiB + 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new XlsxReadError("This file isn't a readable .xlsx workbook (no ZIP directory). Save it as .xlsx or .csv and try again.");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, CdEntry>();
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new XlsxReadError("The workbook's ZIP directory is damaged.");
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    if (flags & 0x1) throw new XlsxReadError("This workbook is password-protected. Remove the password, or export it as .csv.");
    out.set(name, { name, method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function readPart(buf: Buffer, dir: Map<string, CdEntry>, name: string, budget: InflateBudget): string | null {
  const e = dir.get(name);
  if (!e) return null;
  if (e.localOffset + 30 > buf.length) throw new XlsxReadError("The workbook's ZIP entries are damaged.");
  if (buf.readUInt32LE(e.localOffset) !== 0x04034b50) throw new XlsxReadError("The workbook's ZIP entries are damaged.");
  const nameLen = buf.readUInt16LE(e.localOffset + 26);
  const extraLen = buf.readUInt16LE(e.localOffset + 28);
  const start = e.localOffset + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + e.compressedSize);
  let data: Buffer;
  if (e.method === 0) data = raw;
  else if (e.method === 8) {
    try {
      data = zlib.inflateRawSync(raw, { maxOutputLength: Math.min(MAX_PART_BYTES, budget.left) });
    } catch {
      throw new XlsxReadError("The workbook is damaged or expands to more data than an import can hold. Export it as .csv, or split it.");
    }
  } else throw new XlsxReadError(`The workbook uses a compression method (${e.method}) this importer can't read. Export it as .csv.`);
  budget.left -= data.length;
  if (budget.left < 0) throw new XlsxReadError("The workbook expands to more data than an import can hold. Export it as .csv, or split it.");
  return data.toString("utf8");
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

// ── Linear element scanning ──────────────────────────────────────────────────
//
// Every element this reader extracts used to be matched by a regex of the
// shape `<tag…>([\s\S]*?)<\/tag>`. On an UNCLOSED tag that shape is
// quadratic: the engine retries the lazy body from every opening tag to the
// end of the part. A part may inflate to MAX_PART_BYTES, and "<si>" repeated
// compresses to almost nothing, so a small upload could hold the event loop
// — every tenant's requests — for hours (160 KB of "<si>" took 2.7 s; G-1
// internal review, polynomial-redos class, 2026-12-09).
//
// The scanners below return EXACTLY what those regexes returned (same
// matches, same captures, same order) in one forward pass.
// `xlsxReaderIsLinear.test.ts` proves it by differential fuzzing against the
// original regexes, kept there as the oracle, and bounds the time.

/**
 * `xml.indexOf(needle, from)` for a non-decreasing sequence of `from`s, in
 * amortized linear time: a hit at H found from F answers every later
 * F ≤ from ≤ H, and a miss from F answers every later from ≥ F.
 */
function forwardFinder(xml: string, needle: string): (from: number) => number {
  let lastFrom = -1;
  let lastHit = -1;
  let missFrom = Infinity;
  return (from: number): number => {
    if (from >= missFrom) return -1;
    if (from >= lastFrom && lastHit >= from) return lastHit;
    const hit = xml.indexOf(needle, from);
    if (hit < 0) missFrom = from;
    else {
      lastFrom = from;
      lastHit = hit;
    }
    return hit;
  };
}

const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /\w/.test(ch);
const isSpaceChar = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

/** The captures of `/<si>([\s\S]*?)<\/si>|<si\/>/g` over `xml`, in order. */
export function scanSharedStringItems(xml: string): Array<string | undefined> {
  const out: Array<string | undefined> = [];
  const close = forwardFinder(xml, "</si>");
  let p = xml.indexOf("<si");
  while (p >= 0) {
    let next = p + 1;
    if (xml.startsWith("<si>", p)) {
      const q = close(p + 4);
      if (q >= 0) {
        out.push(xml.slice(p + 4, q));
        next = q + 5;
      }
    } else if (xml.startsWith("<si/>", p)) {
      out.push(undefined);
      next = p + 5;
    }
    p = xml.indexOf("<si", next);
  }
  return out;
}

/** The captures of `/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g` over `xml`, in order. */
export function scanTextRuns(xml: string): Array<string | undefined> {
  const out: Array<string | undefined> = [];
  const close = forwardFinder(xml, "</t>");
  const gt = forwardFinder(xml, ">");
  let p = xml.indexOf("<t");
  while (p >= 0) {
    let next = p + 1;
    const c = xml[p + 2];
    if (c === ">") {
      const q = close(p + 3);
      if (q >= 0) {
        out.push(xml.slice(p + 3, q));
        next = q + 4;
      }
    } else if (isSpaceChar(c)) {
      const g = gt(p + 3);
      if (g >= 0) {
        const q = close(g + 1);
        if (q >= 0) {
          out.push(xml.slice(g + 1, q));
          next = q + 4;
        } else if (xml[g - 1] === "/") {
          out.push(undefined);
          next = g + 1;
        }
      }
    } else if (c === "/" && xml[p + 3] === ">") {
      out.push(undefined);
      next = p + 4;
    }
    p = xml.indexOf("<t", next);
  }
  return out;
}

/**
 * The matches of `/<TAG\b([^>]*?)(?:\/>|>([\s\S]*?)<\/TAG>)/g` over `xml`, in
 * order: `attrs` is the first capture, `inner` the second (undefined for a
 * self-closing element).
 */
export function scanElements(xml: string, tag: string): Array<{ attrs: string; inner: string | undefined }> {
  const out: Array<{ attrs: string; inner: string | undefined }> = [];
  const open = `<${tag}`;
  const close = forwardFinder(xml, `</${tag}>`);
  const gt = forwardFinder(xml, ">");
  let p = xml.indexOf(open);
  while (p >= 0) {
    let next = p + 1;
    const a = p + open.length;
    if (!isWordChar(xml[a])) {
      const g = gt(a);
      if (g >= 0) {
        if (g - 1 >= a && xml[g - 1] === "/") {
          out.push({ attrs: xml.slice(a, g - 1), inner: undefined });
          next = g + 1;
        } else {
          const q = close(g + 1);
          if (q >= 0) {
            out.push({ attrs: xml.slice(a, g), inner: xml.slice(g + 1, q) });
            next = q + tag.length + 3;
          }
        }
      }
    }
    p = xml.indexOf(open, next);
  }
  return out;
}

/** The capture of `/<v>([\s\S]*?)<\/v>/.exec(xml)?.[1]`. */
export function firstValue(xml: string): string | undefined {
  const p = xml.indexOf("<v>");
  if (p < 0) return undefined;
  const q = xml.indexOf("</v>", p + 3);
  return q < 0 ? undefined : xml.slice(p + 3, q);
}

/** A value read from the file, made safe to embed in a RegExp source. */
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every <t>…</t> inside one string item, concatenated (rich text has several runs). */
function textOf(xml: string): string {
  let out = "";
  for (const run of scanTextRuns(xml)) out += run ?? "";
  return decodeXml(out);
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function firstSheetPath(buf: Buffer, dir: Map<string, CdEntry>, budget: InflateBudget): string {
  const workbook = readPart(buf, dir, "xl/workbook.xml", budget);
  const rels = readPart(buf, dir, "xl/_rels/workbook.xml.rels", budget);
  if (workbook && rels) {
    const sheet = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook) ?? /<sheet\b[^>]*\bid="([^"]+)"/.exec(workbook);
    if (sheet) {
      // The id is file text: escaped, or a crafted id is a pattern of its own.
      const id = escapeRegExp(sheet[1]);
      const rel = new RegExp(`<Relationship\\b[^>]*\\bId="${id}"[^>]*\\bTarget="([^"]+)"`).exec(rels)
        ?? new RegExp(`<Relationship\\b[^>]*\\bTarget="([^"]+)"[^>]*\\bId="${id}"`).exec(rels);
      if (rel) {
        const target = rel[1].replace(/^\//, "");
        return target.startsWith("xl/") ? target : `xl/${target}`;
      }
    }
  }
  if (dir.has("xl/worksheets/sheet1.xml")) return "xl/worksheets/sheet1.xml";
  throw new XlsxReadError("The workbook has no worksheet this importer can find.");
}

export function readXlsx(buf: Buffer, opts: { maxRows: number }): { headers: string[]; rows: string[][]; truncated: boolean } {
  try {
    return readXlsxUnchecked(buf, opts);
  } catch (err) {
    if (err instanceof XlsxReadError) throw err;
    // A malformed offset reads past the buffer (RangeError) — the file's fault,
    // not the server's: a 400 the customer can act on, never a 500.
    if (err instanceof RangeError) throw new XlsxReadError("The workbook's ZIP structure is damaged. Save it again as .xlsx, or export it as .csv.");
    throw err;
  }
}

function readXlsxUnchecked(buf: Buffer, opts: { maxRows: number }): { headers: string[]; rows: string[][]; truncated: boolean } {
  if (buf.length < 22) throw new XlsxReadError("The file is empty.");
  const budget: InflateBudget = { left: MAX_TOTAL_INFLATED_BYTES };
  if (buf.readUInt32LE(0) === 0xe011cfd0) {
    throw new XlsxReadError("This is an older .xls (or a password-protected) workbook. Save it as .xlsx or .csv and try again.");
  }
  const dir = readCentralDirectory(buf);
  const sheetXml = readPart(buf, dir, firstSheetPath(buf, dir, budget), budget);
  if (!sheetXml) throw new XlsxReadError("The workbook's first sheet is missing.");
  const sstXml = readPart(buf, dir, "xl/sharedStrings.xml", budget);
  const shared: string[] = [];
  if (sstXml) for (const item of scanSharedStringItems(sstXml)) shared.push(textOf(item ?? ""));

  const grid: string[][] = [];
  let truncated = false;
  for (const rowEl of scanElements(sheetXml, "row")) {
    const body = rowEl.inner ?? "";
    const cells: string[] = [];
    let next = 0;
    for (const c of scanElements(body, "c")) {
      const attrs = c.attrs;
      const inner = c.inner ?? "";
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const col = ref ? columnIndex(ref) : next;
      if (!(col >= 0 && col < XLSX_MAX_COLUMNS)) {
        throw new XlsxReadError(`The sheet uses more than ${XLSX_MAX_COLUMNS.toLocaleString("en-US")} columns. Remove the unused columns, or export it as .csv.`);
      }
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "n";
      const v = firstValue(inner);
      let value = "";
      if (type === "s") value = v !== undefined ? (shared[Number(v)] ?? "") : "";
      else if (type === "inlineStr") value = textOf(inner);
      else if (type === "b") value = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else value = v !== undefined ? decodeXml(v) : "";
      while (cells.length < col) cells.push("");
      cells[col] = value.trim();
      next = col + 1;
    }
    grid.push(cells);
    if (grid.length > opts.maxRows + 1) {
      truncated = true;
      break;
    }
  }
  const headerIdx = grid.findIndex((r) => r.some((c) => c.length > 0));
  if (headerIdx < 0) return { headers: [], rows: [], truncated: false };
  const headers = grid[headerIdx];
  const rows = grid
    .slice(headerIdx + 1, headerIdx + 1 + opts.maxRows)
    .map((r) => headers.map((_, i) => r[i] ?? ""))
    .filter((r) => r.some((c) => c.length > 0));
  return { headers, rows, truncated };
}
