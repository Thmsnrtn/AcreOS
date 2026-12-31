/**
 * Where a typed letter's words really sit on the printed page.
 *
 * A letter written as plain words has no layout of its own. A sequence's letter
 * was printed from the very top left corner, over the place the recipient's
 * address is printed, and a campaign letter longer than a page ran to the paper's
 * edge at each page break. The page is laid out by the REAL renderer the house
 * mail prints from, and the words are measured on the PDF. Nothing is mailed.
 * Skipped where no Chromium is installed, like houseLetterRenderReal.test.ts.
 */
import { existsSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ printed: [] as string[] }));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/services/mail/router", () => ({
  MailRouter: class {
    async route(o: { pieces: Array<{ vars: { htmlContent: string } }> }) {
      for (const p of o.pieces) H.printed.push(p.vars.htmlContent);
      return { chosenProvider: "lob", result: { pieces: [{ providerPieceId: "ltr_1" }] } };
    }
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { mailCopyHtml } from "../../shared/outreach/campaignMailMerge";
import { customerLetterToHtml } from "../../shared/outreach/plainTextHtml";

const chrome = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.CHROMIUM_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/opt/pw-browsers/chromium",
].find((p) => p && existsSync(p));
if (chrome && !process.env.PUPPETEER_EXECUTABLE_PATH) process.env.CHROMIUM_PATH = chrome;

const LEAD = { id: 7, organizationId: 1, firstName: "Ana", lastName: "Ruiz", address: "1 Elm St", city: "Llano", state: "TX", zip: "78643" };
const INCH = 72;
/** Baselines and glyph shapes don't sit exactly on a margin. */
const SLACK = 2;

/** For each page, how far its words stay from the top, bottom and left edges, in points. */
async function clearances(html: string): Promise<Array<{ top: number; bottom: number; left: number; right: number }>> {
  const { renderLetterHtmlToPdf } = await import("../../server/services/mail/letterRender");
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await getDocument({ data: new Uint8Array(await renderLetterHtmlToPdf(html)) }).promise;
  const pages: Array<{ top: number; bottom: number; left: number; right: number }> = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [, , width, height] = page.view;
    const words = (await page.getTextContent()).items.flatMap((i) =>
      "str" in i && i.str.trim() ? [{ x: i.transform[4] as number, y: i.transform[5] as number, w: i.width, h: i.height }] : [],
    );
    expect(words.length, `page ${n} has words`).toBeGreaterThan(0);
    pages.push({
      top: height - Math.max(...words.map((w) => w.y + w.h)),
      bottom: Math.min(...words.map((w) => w.y)),
      left: Math.min(...words.map((w) => w.x)),
      right: width - Math.max(...words.map((w) => w.x + w.w)),
    });
  }
  await doc.loadingTask.destroy();
  return pages;
}

function expectOnThePage(pages: Awaited<ReturnType<typeof clearances>>): void {
  for (const [i, p] of pages.entries()) {
    // The first page also keeps the address area clear.
    expect(p.top, `top of page ${i + 1}`).toBeGreaterThanOrEqual((i === 0 ? 3 : 1) * INCH - SLACK);
    expect(p.bottom, `bottom of page ${i + 1}`).toBeGreaterThanOrEqual(INCH - SLACK);
    expect(p.left, `left of page ${i + 1}`).toBeGreaterThanOrEqual(INCH - SLACK);
    expect(p.right, `right of page ${i + 1}`).toBeGreaterThanOrEqual(INCH - SLACK);
  }
}

const SHORT = "Hello Ana,\n\nI would like to buy your land.\nCall me.\n\nTom";
const LONG = Array.from({ length: 45 }, (_, i) => `Paragraph ${i + 1}. ${"I would like to buy your land in Llano County. ".repeat(2)}`).join("\n\n");

beforeEach(() => void (H.printed.length = 0));

describe.runIf(Boolean(chrome))("a typed letter on paper (real Chromium)", () => {
  it.each([["a short letter", SHORT, 1], ["a letter of several pages", LONG, 3]])("a campaign prints %s inside its margins", async (_what, copy, atLeast) => {
    const pages = await clearances(mailCopyHtml(copy, LEAD, "letter"));
    expect(pages.length).toBeGreaterThanOrEqual(atLeast);
    expectOnThePage(pages);
  }, 180_000);

  it("a sequence prints its letter the same way", async () => {
    const { sequenceProcessorService } = await import("../../server/services/sequenceProcessor");
    expect(await sequenceProcessorService.sendDirectMail(LEAD as never, "Your land", LONG)).toEqual({ status: "sent" });
    expect(H.printed).toHaveLength(1);
    const pages = await clearances(H.printed[0]);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expectOnThePage(pages);
  }, 180_000);
});

describe("a letter written as HTML", () => {
  it("brings its own layout", () => {
    const html = '<div style="margin:1in"><p>Hello</p></div>';
    expect(customerLetterToHtml(html)).toBe(html);
    expect(mailCopyHtml(html, LEAD, "letter")).toBe(html);
  });
});
