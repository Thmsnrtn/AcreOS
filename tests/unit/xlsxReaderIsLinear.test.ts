/**
 * The .xlsx import reader scans customer-uploaded XML in LINEAR time, and
 * returns exactly what its old regexes returned.
 *
 * Every element the reader extracts was matched by a regex of the shape
 * `<tag…>([\s\S]*?)<\/tag>`, which is quadratic on an unclosed tag. A part may
 * inflate to 64 MB and "<si>" repeated compresses to almost nothing, so a
 * small upload could hold the event loop for hours (G-1 internal review,
 * polynomial-redos class). The relationship lookup also built a RegExp from a
 * sheet id read out of the file, unescaped.
 *
 *   1. Each scanner is differentially fuzzed against the ORIGINAL regex, kept
 *      here as the oracle: same matches, same captures, same order.
 *   2. Each scanner handles 2 MB of its own worst case in well under a second.
 *   3. A workbook whose sheet id is a catastrophic pattern still reads.
 */
import { describe, it, expect, vi } from "vitest";
import zlib from "node:zlib";
import {
  scanSharedStringItems,
  scanTextRuns,
  scanElements,
  firstValue,
  readXlsx,
  XlsxReadError,
} from "../../server/services/imports/xlsxReader";

vi.setConfig({ testTimeout: 120_000 });

// ── The oracles: the regexes the reader used before ─────────────────────────
const ORACLE = {
  si: (x: string) => [...x.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => m[1]),
  t: (x: string) => [...x.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)].map((m) => m[1]),
  row: (x: string) =>
    [...x.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)].map((m) => ({ attrs: "", inner: m[1] })),
  c: (x: string) => [...x.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((m) => ({ attrs: m[1], inner: m[2] })),
  v: (x: string) => /<v>([\s\S]*?)<\/v>/.exec(x)?.[1],
};

function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/** Random strings built from the tokens each pattern cares about, plus noise. */
function fuzz(tokens: string[], seed: number, n: number, check: (x: string) => void) {
  const r = rng(seed);
  const alphabet = [...tokens, "<", ">", "/", " ", "\t", "\n", "a", "_", "=", '"', "1"];
  for (let i = 0; i < n; i++) {
    let x = "";
    const len = Math.floor(r() * 14);
    for (let j = 0; j < len; j++) x += alphabet[Math.floor(r() * alphabet.length)];
    check(x);
  }
}

describe("each scanner answers exactly what its regex answered", () => {
  it("shared-string items <si>", () => {
    fuzz(["<si>", "</si>", "<si/>", "<si", "<sis>", "si>"], 1, 40_000, (x) =>
      expect(scanSharedStringItems(x), JSON.stringify(x)).toEqual(ORACLE.si(x)),
    );
  });

  it("text runs <t>", () => {
    fuzz(["<t>", "</t>", "<t/>", "<t ", "<t\t", "<t", "<tx>", "/>", '<t xml:space="preserve">'], 2, 40_000, (x) =>
      expect(scanTextRuns(x), JSON.stringify(x)).toEqual(ORACLE.t(x)),
    );
  });

  it("rows <row>", () => {
    fuzz(["<row>", "</row>", "<row/>", "<row ", "<row", "<rows>", '<row r="1">', "/>"], 3, 40_000, (x) =>
      expect(scanElements(x, "row").map((e) => ({ attrs: "", inner: e.inner })), JSON.stringify(x)).toEqual(ORACLE.row(x)),
    );
  });

  it("cells <c> (attributes included)", () => {
    fuzz(["<c>", "</c>", "<c/>", "<c ", "<c", "<cx>", '<c r="A1" t="s">', "/>", "<col>"], 4, 40_000, (x) =>
      expect(scanElements(x, "c"), JSON.stringify(x)).toEqual(ORACLE.c(x)),
    );
  });

  it("first value <v>", () => {
    fuzz(["<v>", "</v>", "<v", "v>", "</v"], 5, 40_000, (x) => expect(firstValue(x), JSON.stringify(x)).toBe(ORACLE.v(x)));
  });
});

describe("each scanner is linear on the input that made its regex quadratic", () => {
  const MB2 = 2 * 1024 * 1024;
  const worst: Array<[string, () => unknown]> = [
    ["unclosed <si>", () => scanSharedStringItems("<si>".repeat(MB2 / 4))],
    ["unclosed <t>", () => scanTextRuns("<t>".repeat(MB2 / 3))],
    ["unclosed <t x>", () => scanTextRuns("<t x>".repeat(MB2 / 5))],
    ["<t with no >", () => scanTextRuns("<t ".repeat(MB2 / 3))],
    ["unclosed <row>", () => scanElements("<row>".repeat(MB2 / 5), "row")],
    ["<row with no >", () => scanElements("<row ".repeat(MB2 / 5), "row")],
    ["unclosed <c>", () => scanElements("<c>".repeat(MB2 / 3), "c")],
    ["unclosed <v>", () => firstValue("<v>".repeat(MB2 / 3))],
  ];
  it.each(worst)("%s at 2 MB", (_label, run) => {
    const t = performance.now();
    run();
    expect(performance.now() - t).toBeLessThan(1_000);
  });
});

// ── A real (stored, uncompressed-method-8) workbook, hand-built ─────────────
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text, "utf-8"));
    const raw = Buffer.from(text, "utf-8");
    const nameBuf = Buffer.from(name, "utf-8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe("the relationship lookup treats the sheet id as text", () => {
  it("reads a workbook whose sheet id is a catastrophic pattern, and a hostile shared-strings part, quickly", () => {
    const evilId = "(a|a|a)*(a|a|a)*(a|a|a)*$";
    const book = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1" r:id="${evilId}"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="${evilId}" Target="worksheets/data.xml"/>${"a".repeat(40)}</Relationships>`,
      "xl/worksheets/data.xml":
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>apn</t></is></c></row>' +
        '<row r="2"><c r="A1" t="inlineStr"><is><t xml:space="preserve">Ada</t></is></c><c r="B1"><v>101</v></c></row></sheetData></worksheet>',
      "xl/sharedStrings.xml": "<sst><si><t>name</t></si>" + "<si>".repeat(200_000) + "</sst>",
    });
    const t = performance.now();
    let out: ReturnType<typeof readXlsx> | undefined;
    try {
      out = readXlsx(book, { maxRows: 10 });
    } catch (e) {
      if (!(e instanceof XlsxReadError)) throw e;
    }
    expect(performance.now() - t).toBeLessThan(2_000);
    expect(out).toEqual({ headers: ["name", "apn"], rows: [["Ada", "101"]], truncated: false });
  });
});
