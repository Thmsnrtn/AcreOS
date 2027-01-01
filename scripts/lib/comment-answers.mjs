/**
 * Where a file's comments are, kept on disk so each file is parsed once.
 *
 * Both comment strippers (tests/helpers/stripComments.ts for tests,
 * scripts/lib/strip-comments.mjs for lint scripts) parse a file to find its
 * comments. About 90 tests and 16 lint scripts sweep the whole repository, each
 * in its own process, so each parsed every file again. On 2027-01-01 one of them
 * passed its two-minute budget on a busy coverage run.
 *
 * Where the comments sit depends only on the text, on the code that finds them
 * and on the TypeScript version, so the name of a saved answer is a hash of all
 * three: an edit to any of them asks a question nobody has answered yet. Only
 * the spans are saved, never the code. A saved answer is used only if every span
 * starts on a comment opener and the spans are in order; anything else is parsed
 * afresh, so a cut-off or damaged file costs time and never changes a verdict.
 * Failing to write one is not an error.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FOLDER = path.join(HERE, "../../node_modules/.cache/comment-answers");

const finderText = new Map();
/** @param {string} finder path of the file whose code finds the spans @param {string} source @returns {string} */
export function savedAnswerFile(finder, source) {
  if (!finderText.has(finder)) finderText.set(finder, `${ts.version}\0${readFileSync(finder, "utf8")}\0`);
  return path.join(FOLDER, createHash("sha256").update(finderText.get(finder)).update(source).digest("hex"));
}

function savedSpans(source, file) {
  try {
    const spans = JSON.parse(readFileSync(file, "utf8"));
    let from = 0;
    // Anything that isn't a list of pairs throws here or fails a check below.
    for (const [start, end] of spans) {
      if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
      if (start < from || end < start + 2 || end > source.length) return undefined;
      if (source[start] !== "/" || (source[start + 1] !== "/" && source[start + 1] !== "*")) return undefined;
      from = end;
    }
    return spans;
  } catch {
    return undefined;
  }
}

/**
 * The saved answer for this text, or `find()`'s, which is then saved.
 * @param {string} finder @param {string} source @param {() => Array<[number, number]>} find
 * @returns {Array<[number, number]>}
 */
export function spansFromDiskOr(finder, source, find) {
  const file = savedAnswerFile(finder, source);
  const saved = savedSpans(source, file);
  if (saved) return saved;
  const spans = find();
  try {
    mkdirSync(FOLDER, { recursive: true });
    // Written aside and renamed, so another process never reads half a file.
    const aside = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    writeFileSync(aside, JSON.stringify(spans));
    renameSync(aside, file);
  } catch {
    // A read-only or full disk: the answer is still right, just not kept.
  }
  return spans;
}

/** Spans become spaces; line breaks stay, so every offset and line still matches. */
export function blankSpans(source, spans) {
  let out = "";
  let from = 0;
  for (const [start, end] of spans) {
    out += source.slice(from, start) + source.slice(start, end).replace(/[^\n]/g, " ");
    from = end;
  }
  return out + source.slice(from);
}
