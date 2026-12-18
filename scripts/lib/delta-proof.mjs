/**
 * scripts/lib/delta-proof.mjs — is a re-composed PR head the SAME change that
 * was audited?
 *
 * WHY. An audit verdict is pinned to an exact head. When main moves, a PR
 * that touches a shared hand-off file (docs/company/next-moves.md) goes
 * `dirty`, gets main merged in, and so gets a NEW head. The code it carries is
 * usually byte-identical to the audited head, but the verdict no longer
 * names it, so a seat re-proves the composition by hand: the same file set,
 * every file identical, the hand-off file a clean union. On 2026-12-17 one
 * landing (#1458) forced five of those by-hand proofs. This module is that
 * proof as a command, so it costs seconds instead of a seat.
 *
 * WHAT IT PROVES, for an audited head A and a candidate head C:
 *   1. Each side's delta is read against its OWN merge-base with `base`
 *      (default origin/main): Ab = merge-base(A, base), Cb = merge-base(C, base).
 *   2. The changed-file sets (Ab..A and Cb..C) are EQUAL. A file added or
 *      dropped is a different change.
 *   3. Every changed file outside the hand-off list has the SAME blob at A and
 *      at C (absent at both also counts as the same). This is deliberately
 *      conservative: if main itself touched one of the PR's files, the merged
 *      blob differs and the proof FAILS. That case needs a reviewer's eyes, not
 *      a mechanical carry-over.
 *   4. Every hand-off file at C is exactly main's copy plus the PR's own edit,
 *      as line multisets: C = Cb's copy + (lines A added over Ab) − (lines A
 *      removed from Ab). Nothing missing, nothing extra, no conflict marker.
 *      Whitespace-only lines are not counted: a union inserts blank separators
 *      and they carry no content. (A plain "either side" union check is not
 *      enough: two entries may share a line such as "- **Tests.**", and the
 *      composed file legitimately holds more copies than either side alone.)
 *   5. The delta is not empty. An empty delta proves nothing about anything.
 *
 * WHAT IT DOES NOT PROVE: that the composed tree builds or passes tests (that
 * is CI's job on the candidate head), or that the audit was right.
 *
 * Exits (CLI, scripts/prove-delta-unchanged.mjs): 0 proven, 1 not proven,
 * 2 usage or git error.
 */
import { execFileSync } from "node:child_process";

export const DEFAULT_HANDOFF_FILES = ["docs/company/next-moves.md"];

const MARKER = /^(<{7}|={7}|>{7})(\s|$)/;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function resolveCommit(cwd, ref) {
  return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

function changedFiles(cwd, from, to) {
  return git(cwd, ["diff", "--no-renames", "--name-only", from, to])
    .split("\n")
    .filter(Boolean)
    .sort();
}

/** The blob id of `path` at `commit`, or null when the path is absent there. */
function blobAt(cwd, commit, path) {
  try {
    return git(cwd, ["rev-parse", "--verify", "--quiet", `${commit}:${path}`]).trim() || null;
  } catch {
    return null;
  }
}

function linesAt(cwd, commit, path) {
  if (blobAt(cwd, commit, path) === null) return [];
  return git(cwd, ["show", `${commit}:${path}`]).split("\n");
}

function counts(lines) {
  const m = new Map();
  for (const l of lines) {
    if (l.trim() === "") continue;
    m.set(l, (m.get(l) ?? 0) + 1);
  }
  return m;
}

/** Positive part of the multiset difference a − b, as a Map. */
function minus(a, b) {
  const out = new Map();
  for (const [line, n] of a) {
    const d = n - (b.get(line) ?? 0);
    if (d > 0) out.set(line, d);
  }
  return out;
}

function expand(m) {
  const out = [];
  for (const [line, n] of m) for (let i = 0; i < n; i++) out.push(line);
  return out;
}

/**
 * The hand-off file the candidate SHOULD hold: main's copy plus the PR's own
 * edit (what A added over its base, less what A removed from it).
 */
function expectedHandoff(auditedLines, auditedBaseLines, mainLines) {
  const a = counts(auditedLines);
  const ab = counts(auditedBaseLines);
  const added = minus(a, ab);
  const removed = minus(ab, a);
  const expected = new Map(counts(mainLines));
  for (const [line, n] of added) expected.set(line, (expected.get(line) ?? 0) + n);
  for (const [line, n] of removed) {
    const left = (expected.get(line) ?? 0) - n;
    if (left > 0) expected.set(line, left);
    else expected.delete(line);
  }
  return expected;
}

/**
 * @param {{ cwd: string, audited: string, candidate: string, base?: string, handoffFiles?: string[] }} opts
 */
export function proveDeltaUnchanged({ cwd, audited, candidate, base = "origin/main", handoffFiles = DEFAULT_HANDOFF_FILES }) {
  const A = resolveCommit(cwd, audited);
  const C = resolveCommit(cwd, candidate);
  const B = resolveCommit(cwd, base);
  const Ab = git(cwd, ["merge-base", A, B]).trim();
  const Cb = git(cwd, ["merge-base", C, B]).trim();

  const filesA = changedFiles(cwd, Ab, A);
  const filesC = changedFiles(cwd, Cb, C);
  const setA = new Set(filesA);
  const setC = new Set(filesC);
  const onlyInAudited = filesA.filter((f) => !setC.has(f));
  const onlyInCandidate = filesC.filter((f) => !setA.has(f));

  const handoff = new Set(handoffFiles);
  const blobDiffs = [];
  const handoffResults = [];
  for (const f of filesC) {
    if (!setA.has(f)) continue;
    if (handoff.has(f)) {
      const c = linesAt(cwd, C, f);
      const expected = expectedHandoff(linesAt(cwd, A, f), linesAt(cwd, Ab, f), linesAt(cwd, Cb, f));
      const actual = counts(c);
      handoffResults.push({
        file: f,
        missing: expand(minus(expected, actual)),
        extra: expand(minus(actual, expected)),
        markers: c.filter((l) => MARKER.test(l)).length,
      });
      continue;
    }
    if (blobAt(cwd, A, f) !== blobAt(cwd, C, f)) blobDiffs.push(f);
  }

  const empty = filesA.length === 0 || filesC.length === 0;
  const handoffClean = handoffResults.every(
    (h) => h.missing.length === 0 && h.extra.length === 0 && h.markers === 0,
  );
  const ok = !empty && onlyInAudited.length === 0 && onlyInCandidate.length === 0 && blobDiffs.length === 0 && handoffClean;

  return {
    ok,
    audited: A,
    candidate: C,
    auditedBase: Ab,
    candidateBase: Cb,
    files: filesC,
    empty,
    onlyInAudited,
    onlyInCandidate,
    blobDiffs,
    handoff: handoffResults,
  };
}

/** A plain-words report of a proveDeltaUnchanged result. */
export function formatDeltaProof(r) {
  const s = (sha) => sha.slice(0, 9);
  const out = [];
  out.push(`audited   ${s(r.audited)} (base ${s(r.auditedBase)})`);
  out.push(`candidate ${s(r.candidate)} (base ${s(r.candidateBase)})`);
  out.push(`files changed: ${r.files.length}`);
  if (r.empty) out.push("NOT PROVEN: an empty delta proves nothing");
  for (const f of r.onlyInAudited) out.push(`NOT PROVEN: ${f} is in the audited change but not the candidate`);
  for (const f of r.onlyInCandidate) out.push(`NOT PROVEN: ${f} is in the candidate but was not audited`);
  for (const f of r.blobDiffs) out.push(`NOT PROVEN: ${f} differs from the audited head`);
  for (const h of r.handoff) {
    const bad = h.missing.length + h.extra.length + h.markers;
    out.push(
      `${bad ? "NOT PROVEN" : "composition ok"}: ${h.file} — main's copy plus the PR's own edit: ` +
        `${h.missing.length} lines missing, ${h.extra.length} extra, ${h.markers} markers`,
    );
    for (const l of h.missing.slice(0, 5)) out.push(`  missing: ${l}`);
    for (const l of h.extra.slice(0, 5)) out.push(`  extra:   ${l}`);
  }
  out.push(r.ok ? "PROVEN: the candidate carries exactly the audited change" : "NOT PROVEN");
  return out.join("\n");
}
