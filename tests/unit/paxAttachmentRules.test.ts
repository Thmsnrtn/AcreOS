/**
 * What may be attached to Pax, and what each file becomes before the model
 * (or the knowledge base) sees it. A PDF used to go through a UTF-8 decode, so
 * Pax was given raw PDF bytes; every composer offered 10 MB while the server
 * refused a body over 1 MB.
 *
 * Mutations recorded (each reverted after its red run) are listed in
 * docs/company/next-moves/2026-12-21-pax-attachments-and-failures.md.
 */
import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import PDFDocument from "pdfkit";
import { makePdf } from "../helpers/pdfFixture";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { groundInAttachments, preparePaxAttachments } from "../../server/ai/paxAttachments";
import { installBodyParsers } from "../../server/middleware/bodyParsing";
import { buildPaxGuardContext } from "../../server/ai/paxSourceExtraction";
import { checkPaxFiles } from "../../client/src/lib/pax-turn";
import {
  PAX_ATTACHMENT_BODY_LIMIT_BYTES,
  PAX_ATTACHMENT_MAX_FILES,
  PAX_ATTACHMENT_MAX_TOTAL_BYTES,
  PAX_CHAT_ACCEPT,
  PAX_DOCUMENT_ACCEPT,
  PAX_PICTURE_MAX_BYTES,
  paxAttachmentType,
} from "../../shared/pax/attachments";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const dataUrl = (b: Buffer | string, mime = "application/octet-stream") =>
  `data:${mime};base64,${Buffer.from(b).toString("base64")}`;
const one = (name: string, bytes: Buffer | string, pictures = true, mimeType?: string) =>
  preparePaxAttachments([{ name, content: dataUrl(bytes), mimeType }], { pictures });

async function refusal(result: ReturnType<typeof one>): Promise<string> {
  const r = await result;
  if (r.ok) throw new Error("the file was accepted");
  return r.message;
}

function pdfSaying(text: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument();
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.text(text);
    doc.end();
  });
}

describe("types Pax reads", () => {
  it("a PDF becomes its text, not its bytes", async () => {
    const r = await one("deed.pdf", await pdfSaying("Parcel 123-45 asking price $12,500"));
    if (!r.ok) throw new Error(r.message);
    expect(r.files[0].text).toContain("Parcel 123-45 asking price $12,500");
    expect(r.files[0].text).not.toContain("%PDF");
  });

  it("a PDF with no text in it is refused in words, and says what to do", async () => {
    const blank = await pdfSaying("");
    expect(await refusal(one("scan.pdf", blank))).toMatch(/looks like a scan.*Attach a picture/);
    expect(await refusal(one("scan.pdf", blank, false))).toMatch(/looks like a scan.*text you can select/);
  });

  it("a long PDF says how much of it was read", async () => {
    const r = await one("long.pdf", await makePdf(35));
    if (!r.ok) throw new Error(r.message);
    expect(r.files[0].text).toContain("Page 30");
    expect(r.files[0].text).not.toContain("Page 31");
    expect(r.files[0].text).toMatch(/first 30 of 35 pages/);
  });

  it("a damaged PDF or Word file is refused, not passed on", async () => {
    expect(await refusal(one("broken.pdf", "%PDF-1.7 nothing here"))).toMatch(/couldn't open broken\.pdf/);
    expect(await refusal(one("broken.docx", "not a zip"))).toMatch(/couldn't open broken\.docx/);
  });

  it("a CSV is read whatever type the browser gave it, in the encodings Excel writes", async () => {
    for (const mime of ["", "text/csv", "application/vnd.ms-excel", "image/png"]) {
      const r = await one("leads.csv", "name\nAna", true, mime);
      if (!r.ok) throw new Error(r.message);
      expect(r.files[0].mimeType).toBe("text/csv");
    }
    const text = async (b: Buffer) => {
      const r = await one("leads.csv", b);
      if (!r.ok) throw new Error(r.message);
      return Buffer.from(r.files[0].content, "base64").toString("utf8");
    };
    expect(await text(Buffer.from("name\nJos\xe9", "latin1"))).toBe("name\nJosé");
    expect(await text(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("name\nJosé", "utf16le")]))).toBe("name\nJosé");
  });

  it("bytes that are not text are refused under a text name", async () => {
    expect(await refusal(one("leads.csv", Buffer.from([1, 0, 2, 0, 200, 0])))).toMatch(/isn't a plain text file/);
    expect(await refusal(one("empty.csv", ""))).toMatch(/is empty/);
  });

  it("a picture keeps the type its bytes say, and a fake one is refused", async () => {
    const r = await one("plat.jpg", PNG, true, "image/jpeg");
    if (!r.ok) throw new Error(r.message);
    expect(r.files[0].mimeType).toBe("image/png");
    expect(await refusal(one("plat.png", "hello"))).toMatch(/isn't a picture Pax can open/);
    expect(await refusal(one("plat.png", PNG, false))).toMatch(/can't keep a picture here/);
  });

  it("everything else is refused by name with a way forward", async () => {
    for (const [name, says] of [
      ["book.xlsx", /CSV/],
      ["old.doc", /\.docx or a PDF/],
      ["photo.heic", /JPG/],
      ["tool.exe", /Attach one of these instead/],
      ["archive.zip", /Attach one of these instead/],
    ] as const) {
      const message = await refusal(one(name, "x"));
      expect(message).toContain(`Pax can't read ${name}`);
      expect(message).toMatch(says);
    }
    // A reported type does not rescue a name we know we cannot read.
    expect(await refusal(one("book.xlsx", "x", true, "text/plain"))).toMatch(/can't read book\.xlsx/);
  });

  it("every type a picker offers is one the rules read", () => {
    for (const ext of PAX_CHAT_ACCEPT.split(",")) expect(paxAttachmentType({ name: `a${ext}` }, { pictures: true }).ok, ext).toBe(true);
    for (const ext of PAX_DOCUMENT_ACCEPT.split(",")) expect(paxAttachmentType({ name: `a${ext}` }, { pictures: false }).ok, ext).toBe(true);
  });
});

describe("the client's cap and the server's limit agree", () => {
  const app = express();
  installBodyParsers(app);
  app.use((req, res) => {
    res.json({ files: req.body?.files?.length ?? null });
  });
  app.use((err: { status?: number }, _q: express.Request, res: express.Response, _n: express.NextFunction) => {
    res.status(err.status ?? 500).json({});
  });

  const third = Math.floor(PAX_ATTACHMENT_MAX_TOTAL_BYTES / 3);
  const largest = {
    message: "m".repeat(20_000),
    files: [1, 2, 3].map((n) => ({ name: `f${n}.csv`, mimeType: "text/csv", content: dataUrl(Buffer.alloc(third, 97), "text/csv") })),
  };

  for (const path of ["/api/ai/chat/stream", "/api/ai/knowledge", "/api/ai/projects/12/files"]) {
    it(`${path} takes the most the client will send, and nothing past its own limit`, async () => {
      const ok = await request(app).post(path).send(largest);
      expect(ok.status).toBe(200);
      expect(ok.body.files).toBe(3);
      const over = await request(app).post(path).send({ message: "m".repeat(PAX_ATTACHMENT_BODY_LIMIT_BYTES) });
      expect(over.status).toBe(413);
    });
  }

  it("the rest of the app keeps its 1 MB limit", async () => {
    expect((await request(app).post("/api/ai/chat").send(largest)).status).toBe(413);
    expect((await request(app).post("/api/leads").send(largest)).status).toBe(413);
  });

  it("client and server refuse the same sizes", async () => {
    const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
    const opts = { maxFiles: PAX_ATTACHMENT_MAX_FILES, pictures: true };
    expect(checkPaxFiles([file("a.csv", PAX_ATTACHMENT_MAX_TOTAL_BYTES)], opts).refused).toEqual([]);
    expect(checkPaxFiles([file("a.csv", PAX_ATTACHMENT_MAX_TOTAL_BYTES + 1)], opts).refused[0]).toMatch(/a\.csv is 5\.1 MB\. The limit is 5\.0 MB/);
    expect(checkPaxFiles([file("a.csv", 3e6), file("b.csv", 3e6)], opts)).toMatchObject({ accepted: [{ name: "a.csv" }], refused: [expect.stringContaining("b.csv")] });
    expect(checkPaxFiles([file("a.png", PAX_PICTURE_MAX_BYTES + 1)], opts).refused[0]).toMatch(/picture up to 3\.5 MB/);

    const big = await one("a.csv", Buffer.alloc(PAX_ATTACHMENT_MAX_TOTAL_BYTES + 1, 97));
    expect(big).toMatchObject({ ok: false, message: expect.stringContaining("5.0 MB") });
    const picture = await one("a.png", Buffer.concat([PNG, Buffer.alloc(PAX_PICTURE_MAX_BYTES)]));
    expect(picture).toMatchObject({ ok: false, message: expect.stringContaining("3.5 MB") });
  });
});

describe("the reply checker knows what the file said", () => {
  const output = "Your file lists 12 leads, including lead 812 and lead 999.";
  const ctx = (userText: string) => buildPaxGuardContext({ output, toolCallsExecuted: [], userText });

  it("a record number the file names is the file's; one it does not is still checked", () => {
    const text = "lead 812\nlead 5";
    expect(ctx(text).claimedLeadIds).toEqual(expect.arrayContaining([812, 999]));
    expect(groundInAttachments(ctx(text), { files: [{ mimeType: "text/csv" }], text }).claimedLeadIds).toEqual([999]);
  });

  it("with a picture and no tool the count check stands aside; with no file nothing changes", () => {
    const base = ctx("what is this?");
    expect(base.countGrounding).toBeDefined();
    expect(groundInAttachments(base, { files: [{ mimeType: "image/png" }], text: "" }).countGrounding).toBeUndefined();
    expect(groundInAttachments(base, { files: [], text: "" })).toBe(base);
  });
});
