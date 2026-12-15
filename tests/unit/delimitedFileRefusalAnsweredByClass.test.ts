/**
 * Census slice 20 — the two CSV imports built on the shared reader (the Note
 * tape and the Tax lot list) answer the reader's refusal by its class, with
 * fixed copy, and answer anything else as a 500.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /api/note-tape/preview and /commit, and the tax researcher's
 *     /imports/lot-list/preview and /commit, each wrapped the read in a try
 *     whose catch returned `err.message` as a 400.
 *   - On the tax side that try also held the org-scoped auction read, so a
 *     DATABASE FAULT came back to the caller as a 400 in the driver's words,
 *     and a broken row-count invariant (assertNoRowLost) as a 400 too.
 *   - The note tape read a header-only file as "no lot rows" — the tax
 *     reader's word, on a note import.
 *
 * The routers, the reader and the refusal class are real; auth, the org
 * middleware, the database and the note commit service are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  DelimitedFileRefusal,
  DELIMITED_FILE_REFUSAL_COPY,
} from "../../server/services/delimitedFileRefusal";
import { parseDelimited } from "../../server/services/taxSaleCsvImport";

const SENTINEL = "SENTINEL-c20d";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|lot rows|rows read but`, "i");

const h = vi.hoisted(() => ({
  dbFault: null as unknown,
  readFault: null as unknown,
  commit: vi.fn(),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u-20" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 20 };
    n();
  },
}));
vi.mock("../../server/utils/permissions", () => ({
  requirePermission: () => (_r: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/services/notes/noteTapeCommit", () => ({
  commitNoteTape: (...a: unknown[]) => h.commit(...a),
}));
vi.mock("../../server/services/notes/noteTapeImport", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/notes/noteTapeImport")>(
    "../../server/services/notes/noteTapeImport",
  );
  return {
    ...actual,
    readNoteTape: (text: string) => {
      if (h.readFault) throw h.readFault;
      return actual.readNoteTape(text);
    },
  };
});
vi.mock("../../server/db", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["from", "where", "orderBy", "innerJoin", "leftJoin"]) chain[m] = () => chain;
  const rows = () => (h.dbFault ? Promise.reject(h.dbFault) : Promise.resolve([]));
  chain.limit = () => rows();
  // Awaiting the chain itself (a read with no .limit) resolves the same way.
  chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => rows().then(ok, bad);
  return { db: { select: () => chain }, pool: {} };
});

import { registerNoteTapeRoutes } from "../../server/routes-note-tape";
import taxResearcherRouter from "../../server/routes-tax-researcher";

const noteCsv = readFileSync(path.join(__dirname, "../../shared/notes/golden/note-tape-golden.csv"), "utf8");

function noteApp() {
  const a = express();
  a.use(express.json({ limit: "6mb" }));
  registerNoteTapeRoutes(a);
  return a;
}
function taxApp() {
  const a = express();
  a.use(express.json({ limit: "6mb" }));
  a.use((req, _res, next) => {
    (req as unknown as { organization: unknown }).organization = { id: 20 };
    (req as unknown as { user: unknown }).user = { id: "u-20" };
    next();
  });
  a.use("/api/tax-researcher", taxResearcherRouter);
  return a;
}

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: select "auction_date" from "tax_sale_auctions" ${SENTINEL}`),
    { cause: { code: "57P01" } },
  );
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.dbFault = null;
  h.readFault = null;
  h.commit.mockReset();
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("the reader refuses by class", () => {
  it.each([
    ["empty", " "],
    ["no_rows", "Loan #,Balance\n"],
  ] as const)("%s", (code, text) => {
    const err = (() => {
      try {
        parseDelimited(text);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(DelimitedFileRefusal);
    expect((err as DelimitedFileRefusal).code).toBe(code);
  });

  it("too_large and too_many_rows", () => {
    const big = "a\n" + "x".repeat(5 * 1024 * 1024);
    const many = "a\n" + "1\n".repeat(20_001);
    for (const [text, code] of [[big, "too_large"], [many, "too_many_rows"]] as const) {
      let err: unknown;
      try {
        parseDelimited(text);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(DelimitedFileRefusal);
      expect((err as DelimitedFileRefusal).code).toBe(code);
    }
  });
});

const NOTE_ROUTES = [
  { name: "note-tape preview", path: "/api/note-tape/preview", extra: {} },
  { name: "note-tape commit", path: "/api/note-tape/commit", extra: { mapping: {}, servicingArrangement: "self_serviced", isConsumerPurpose: false, collateralIsDwelling: false } },
] as const;

describe("note tape", () => {
  for (const r of NOTE_ROUTES) {
    it(`${r.name}: a header-only file is a 400 with fixed copy and its code`, async () => {
      const res = await request(noteApp()).post(r.path).send({ csv: "Loan #,Balance\n", fileName: "x.csv", ...r.extra });
      if (res.status === 422) return expect.fail(`commit body refused by its schema: ${JSON.stringify(res.body)}`);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(DELIMITED_FILE_REFUSAL_COPY.no_rows);
      expect(res.body.details).toEqual({ code: "no_rows" });
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
      expect(h.commit).not.toHaveBeenCalled();
    });

    it(`${r.name}: a fault while reading is a 500, not the caller's 400`, async () => {
      h.readFault = new Error(`hash failed ${SENTINEL}`);
      const res = await request(noteApp()).post(r.path).send({ csv: noteCsv, fileName: "x.csv", ...r.extra });
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
      expect(h.commit).not.toHaveBeenCalled();
    });
  }

  it("the golden tape still previews", async () => {
    const res = await request(noteApp()).post("/api/note-tape/preview").send({ csv: noteCsv, fileName: "golden.csv" });
    expect(res.status).toBe(200);
    expect(res.body.validation.summary.totalRows).toBe(5);
  });
});

const TAX_ROUTES = ["preview", "commit"] as const;
const lotCsv = "Parcel ID,County,State,Minimum Bid\n12-34-56,Maricopa,AZ,1000\n";

describe("tax lot list", () => {
  for (const r of TAX_ROUTES) {
    const p = `/api/tax-researcher/imports/lot-list/${r}`;

    it(`${r}: a header-only file is a 400 with fixed copy and its code`, async () => {
      const res = await request(taxApp()).post(p).send({ csv: "Parcel ID,County\n" });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(DELIMITED_FILE_REFUSAL_COPY.no_rows);
      expect(res.body.details).toEqual({ code: "no_rows" });
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r}: a database fault in the auction read is a 500, never the caller's 400`, async () => {
      h.dbFault = dbFault();
      const res = await request(taxApp()).post(p).send({ csv: lotCsv, auctionId: 3 });
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });
  }

  it("preview of a readable file still answers 200", async () => {
    const res = await request(taxApp())
      .post("/api/tax-researcher/imports/lot-list/preview")
      .send({ csv: lotCsv, auctionId: 3 });
    expect(res.status).toBe(200);
    expect(res.body.committed).toBe(false);
  });
});

describe("no route echoes the reader's text", () => {
  it("the four catches call the class answer, and the copy is fixed", async () => {
    const { stripComments } = await import("../helpers/stripComments");
    for (const f of ["server/routes-note-tape.ts", "server/routes-tax-researcher.ts"]) {
      const src = stripComments(readFileSync(f, "utf8"));
      expect(src.match(/answerDelimitedFileFailure\(res, err\)/g)?.length, f).toBe(2);
      expect(src, f).not.toMatch(/could not be read as a CSV|Could not read the file/);
    }
    const helper = stripComments(readFileSync("server/utils/delimitedFileFailure.ts", "utf8"));
    expect(helper).toMatch(/instanceof DelimitedFileRefusal/);
    expect(helper).not.toMatch(/\.message/);
  });
});
