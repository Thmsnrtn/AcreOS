/**
 * scripts/lib/delta-proof.mjs proves a re-composed PR head carries exactly the
 * audited change. A false PROVEN would carry an audit verdict onto code the
 * auditor never read, so every way the candidate can differ is built here as
 * a real git history and must come back NOT PROVEN.
 *
 * Population: the three kinds of difference the proof reads — the changed-file
 * SET, each non-hand-off file's BLOB, and the hand-off file's line COMPOSITION —
 * plus the empty delta. Each has at least one red case and the clean
 * bring-current is the one green case they are measured against.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { proveDeltaUnchanged, formatDeltaProof } from "../../scripts/lib/delta-proof.mjs";

const ROOT = resolve(__dirname, "../..");
const NM = "docs/company/next-moves.md";
let repo: string;

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  }).trim();
}
function write(path: string, body: string) {
  const p = join(repo, path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}
function commit(msg: string): string {
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", msg);
  return git("rev-parse", "HEAD");
}

const HEADER = "# Next moves\n\nNewest first.\n\n";
const OLD = "## old entry\n\n- **Tests.** old\n";
// Both entries carry one IDENTICAL line, as real entries do ("- **Gates.** …"):
// the composed file must hold two copies, which a set-style union gets wrong.
const SHARED = "- **Gates.** npm run check rc=0.\n";
const PR_ENTRY = "## PR entry\n\n- **Tests.** pr\n" + SHARED;
const MAIN_ENTRY = "## main entry\n\n- **Tests.** main\n" + SHARED;

/**
 * main0 ── main1 (unrelated file + a main next-moves entry)
 *    └── audited (PR: a.ts, b.ts edit, PR next-moves entry)
 * The candidate is built by each test on top of `audited` + main1.
 */
let audited = "";
let main1 = "";
function scaffold() {
  repo = mkdtempSync(join(os.tmpdir(), "delta-proof-"));
  git("init", "-q", "-b", "main");
  write("b.ts", "export const b = 1;\n");
  write(NM, HEADER + OLD);
  commit("main0");
  git("checkout", "-q", "-b", "pr");
  write("a.ts", "export const a = 1;\n");
  write("b.ts", "export const b = 2;\n");
  write(NM, HEADER + PR_ENTRY + "\n" + OLD);
  audited = commit("pr");
  git("checkout", "-q", "main");
  write("c.ts", "export const c = 1;\n");
  write(NM, HEADER + MAIN_ENTRY + "\n" + OLD);
  main1 = commit("main1");
  git("checkout", "-q", "-b", "candidate", audited);
}
/** Merge main1 into the candidate branch, resolving next-moves with `nm`. */
function composeWith(nm: string, extra?: () => void): string {
  try {
    git("merge", "-q", "--no-edit", "main");
  } catch {
    /* expected: next-moves conflicts */
  }
  write(NM, nm);
  extra?.();
  git("add", "-A");
  git("commit", "-q", "--no-verify", "--no-edit");
  return git("rev-parse", "HEAD");
}
const CLEAN_UNION = HEADER + PR_ENTRY + "\n" + MAIN_ENTRY + "\n" + OLD;

function prove(candidate: string) {
  return proveDeltaUnchanged({ cwd: repo, audited, candidate, base: "main" });
}

beforeEach(scaffold);
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("proveDeltaUnchanged", () => {
  it("PROVES a clean bring-current: same files, same blobs, next-moves = main + the PR's entry", () => {
    const c = composeWith(CLEAN_UNION);
    const r = prove(c);
    expect(r.files).toEqual(["a.ts", "b.ts", NM]);
    expect(r.candidateBase).toBe(main1);
    expect(r.handoff).toHaveLength(1);
    expect(r.ok, formatDeltaProof(r)).toBe(true);
  });

  it("counts a line both entries share: two copies are expected, one is missing, three is extra", () => {
    const r = prove(composeWith(CLEAN_UNION));
    expect(r.handoff[0].extra).toEqual([]);
    expect(r.handoff[0].missing).toEqual([]);
    expect(CLEAN_UNION.split(SHARED).length - 1, "fixture: the shared line appears twice").toBe(2);
  });

  it("refuses a composition that collapsed the shared line to one copy", () => {
    const collapsed = HEADER + PR_ENTRY + "\n" + MAIN_ENTRY.replace(SHARED, "") + "\n" + OLD;
    const r = prove(composeWith(collapsed));
    expect(r.ok).toBe(false);
    expect(r.handoff[0].missing).toEqual([SHARED.trimEnd()]);
  });

  it("refuses a candidate whose code file differs from the audited head (blob)", () => {
    const r = prove(composeWith(CLEAN_UNION, () => write("b.ts", "export const b = 3;\n")));
    expect(r.ok).toBe(false);
    expect(r.blobDiffs).toEqual(["b.ts"]);
  });

  it("refuses a candidate that adds a file the auditor never read (set)", () => {
    const r = prove(composeWith(CLEAN_UNION, () => write("sneak.ts", "export {};\n")));
    expect(r.ok).toBe(false);
    expect(r.onlyInCandidate).toEqual(["sneak.ts"]);
  });

  it("refuses a candidate that drops an audited file (set)", () => {
    const r = prove(composeWith(CLEAN_UNION, () => rmSync(join(repo, "a.ts"))));
    expect(r.ok).toBe(false);
    expect(r.onlyInAudited).toEqual(["a.ts"]);
  });

  it("refuses when main itself touched a PR file — that composition needs a reviewer, not a carry-over", () => {
    git("checkout", "-q", "main");
    write("b.ts", "export const b = 1; // main edit\n");
    commit("main2 touches b.ts");
    git("checkout", "-q", "candidate");
    const r = prove(composeWith(CLEAN_UNION, () => write("b.ts", "export const b = 2; // main edit\n")));
    expect(r.ok).toBe(false);
    expect(r.blobDiffs).toEqual(["b.ts"]);
  });

  it("refuses a next-moves that lost main's entry (missing)", () => {
    const r = prove(composeWith(HEADER + PR_ENTRY + "\n" + OLD));
    expect(r.ok).toBe(false);
    expect(r.handoff[0].missing).toContain("## main entry");
  });

  it("refuses a next-moves that lost the PR's own entry (it equals main's, so it leaves the change set)", () => {
    const r = prove(composeWith(HEADER + MAIN_ENTRY + "\n" + OLD));
    expect(r.ok).toBe(false);
    expect(r.onlyInAudited).toEqual([NM]);
  });

  it("refuses a next-moves that lost the PR's entry but kept a stray change (missing)", () => {
    const r = prove(composeWith(HEADER + MAIN_ENTRY + "\n" + OLD + "\n## stray\n"));
    expect(r.ok).toBe(false);
    expect(r.handoff[0].missing).toContain("## PR entry");
    expect(r.handoff[0].extra).toEqual(["## stray"]);
  });

  it("refuses a next-moves that gained a line nobody wrote (extra)", () => {
    const r = prove(composeWith(CLEAN_UNION + "- **Shipped.** something unaudited\n"));
    expect(r.ok).toBe(false);
    expect(r.handoff[0].extra).toEqual(["- **Shipped.** something unaudited"]);
  });

  it("refuses a next-moves that duplicates a shared line once too often (multiset, not set)", () => {
    const r = prove(composeWith(CLEAN_UNION + "- **Tests.** pr\n"));
    expect(r.ok).toBe(false);
    expect(r.handoff[0].extra).toEqual(["- **Tests.** pr"]);
  });

  it("refuses a next-moves with conflict markers left in", () => {
    const r = prove(composeWith("<<<<<<< HEAD\n" + CLEAN_UNION + "=======\n>>>>>>> main\n"));
    expect(r.ok).toBe(false);
    expect(r.handoff[0].markers).toBe(3);
  });

  it("does not count blank separator lines a union inserts", () => {
    const r = prove(composeWith(CLEAN_UNION + "\n\n\n"));
    expect(r.ok, formatDeltaProof(r)).toBe(true);
  });

  it("refuses an empty delta — it proves nothing", () => {
    const r = proveDeltaUnchanged({ cwd: repo, audited: main1, candidate: main1, base: "main" });
    expect(r.empty).toBe(true);
    expect(r.ok).toBe(false);
  });

  it("the CLI exits 0 proven, 1 not proven, 2 on a bad ref", () => {
    const good = composeWith(CLEAN_UNION);
    const cli = join(ROOT, "scripts/prove-delta-unchanged.mjs");
    const run = (...a: string[]) => spawnSync("node", [cli, ...a], { cwd: repo, encoding: "utf8" });
    const ok = run(audited, good, "--base", "main");
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).toContain("PROVEN: the candidate carries exactly the audited change");
    git("checkout", "-q", "-b", "bad", good);
    write("b.ts", "export const b = 9;\n");
    const bad = commit("drift");
    const no = run(audited, bad, "--base", "main");
    expect(no.status).toBe(1);
    expect(no.stdout).toContain("NOT PROVEN: b.ts differs from the audited head");
    expect(run(audited, "no-such-ref", "--base", "main").status).toBe(2);
    expect(run(audited).status).toBe(2);
  });

  it("is reachable: package.json exposes it as prove:delta", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["prove:delta"]).toBe("node scripts/prove-delta-unchanged.mjs");
  });
});
