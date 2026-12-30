/**
 * Note bar-(f) cure — NT-F3 assignment-card copy pins.
 *
 * The note paper pass (paper-pass-note-2026-11.md, NT-F3, HIGH) found the
 * assignment card asserting, as fact, that RangeMeridian's generated assignment
 * template "carries the legally-correct shape" — a live legal conclusion
 * about the sufficiency of a document RangeMeridian generated, spoken on the
 * surface where the operator downloads it, and contradicting the
 * document-template disclaimer it ships next to (DISCLAIMER_DOCUMENT_TEMPLATE:
 * no correctness claimed; recordability and enforceability vary). The pass
 * drafted the replacement sentence verbatim; this test pins that sentence
 * on the card, and pins the legal-conclusion wording off every surface
 * that carried it (the card copy plus the two code comments that repeated
 * the same assertion — routes-notes.ts and noteAssignmentPdf.ts).
 *
 * The card is read comment-stripped so the presence pin can only be
 * satisfied by rendered copy; the two server files are read RAW because
 * the absence pin there is precisely about their comments.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = resolve(__dirname, "../..");
const readRaw = (p: string) => readFileSync(resolve(ROOT, p), "utf8");
const readCode = (p: string) => stripComments(readRaw(p));
const flat = (s: string) => s.replace(/\s+/g, " ");

const card = readCode("client/src/components/note-assignments-card.tsx");
const cardFlat = flat(card);

describe("NT-F3 — assignment card carries the drafted replacement (verbatim)", () => {
  it("the card note is the pass's replacement sentence, whole", () => {
    expect(cardFlat).toContain(
      "Generic template, in the usual allonge-and-assignment form. RangeMeridian does " +
        "not determine that this document is legally sufficient, recordable, or " +
        "enforceable in any state or county — have it reviewed by your own " +
        "attorney and verify local recording requirements before submitting it " +
        "to the title company.",
    );
  });
});

describe("NT-F3 — the legal-conclusion wording is gone everywhere it appeared", () => {
  it("the card no longer asserts a legally-correct shape", () => {
    expect(cardFlat).not.toContain("legally-correct");
    expect(cardFlat).not.toContain("legally correct shape");
  });

  it("the two code comments that repeated the assertion are conformed", () => {
    expect(readRaw("server/routes-notes.ts")).not.toContain("legally-correct shape");
    expect(readRaw("server/services/noteAssignmentPdf.ts")).not.toContain(
      "legally-correct shape",
    );
  });
});
