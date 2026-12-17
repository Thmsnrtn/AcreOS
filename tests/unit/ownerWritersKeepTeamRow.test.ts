/**
 * DEFECT-0265 (1): every production path that makes a user an organization's
 * owner also gives them an active owner team row, in the same transaction.
 *
 * The defect was a writer that set `organizations.owner_id` and nothing else
 * (the recovery console's ownership transfer), so the new owner was refused
 * by `requireRole`, which reads team_members only. The rule here: a server
 * file that WRITES owner_id — `insert(organizations)` (owner_id is NOT NULL,
 * so every insert sets it), a `.update(organizations)` whose set carries
 * `ownerId`, or raw SQL that inserts into organizations or sets owner_id —
 * must call `ensureActiveOwnerRow` (server/services/orgOwnerRow.ts).
 *
 * POPULATION: every .ts file under server/, comments stripped, so a comment
 * naming the helper cannot satisfy the rule and a comment naming a write
 * cannot trip it. Floor: the three writers known today (signup, storage
 * create, the recovery transfer) must each be FOUND as writers — a parser
 * that stops matching one reads exactly like that file being clean.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const HELPER = "server/services/orgOwnerRow.ts";
const KNOWN_WRITERS = [
  "server/middleware/getOrCreateOrg.ts",
  "server/storage/orgRepo.ts",
  "server/routes-admin-recovery.ts",
];

function serverFiles(dir = path.join(ROOT, "server")): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...serverFiles(p));
    else if (ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** The ways a file can write organizations.owner_id. */
function writesOwnerId(code: string): string[] {
  const hits: string[] = [];
  if (/\.insert\(\s*organizations\s*\)/.test(code)) hits.push("insert(organizations)");
  // .update(organizations) … .set({ … ownerId … }) — the set object is the
  // next balanced-ish span; ownerId as a KEY (not organizations.ownerId).
  const upd = /\.update\(\s*organizations\s*\)\s*\.set\(\s*\{([^}]*)\}/g;
  for (const m of code.matchAll(upd)) {
    if (/(^|[\s,{])ownerId\s*[:,}]|(^|[\s,{])ownerId\s*$/.test(m[1])) hits.push(".update(organizations).set({ownerId})");
  }
  if (/insert\s+into\s+"?organizations"?\s*\(/i.test(code)) hits.push("SQL INSERT INTO organizations");
  if (/update\s+"?organizations"?\s+set\b[^;`]*\bowner_id\s*=/i.test(code)) hits.push("SQL UPDATE organizations SET owner_id");
  return hits;
}

describe("every owner_id writer keeps the owner's team row (DEFECT-0265 (1))", () => {
  const files = serverFiles();
  const writers = new Map<string, string[]>();
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join("/");
    if (rel === HELPER) continue;
    const hits = writesOwnerId(stripComments(fs.readFileSync(f, "utf8")));
    if (hits.length) writers.set(rel, hits);
  }

  it("reads the whole server tree", () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it.each(KNOWN_WRITERS)("finds %s as an owner_id writer (vacuity floor)", (rel) => {
    expect(writers.get(rel), `${rel} no longer parses as an owner_id writer`).toBeTruthy();
  });

  it("each writer calls ensureActiveOwnerRow", () => {
    const missing = [...writers]
      .filter(([rel]) => !/\bensureActiveOwnerRow\s*\(/.test(stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"))))
      .map(([rel, hits]) => `${rel}: ${hits.join(", ")}`);
    expect(missing).toEqual([]);
  });

  it("the detector sees each write shape (canaries)", () => {
    expect(writesOwnerId(`await tx.insert(organizations).values({ name })`)).toHaveLength(1);
    expect(writesOwnerId(`await db.update(organizations).set({ ownerId: String(u) }).where(x)`)).toHaveLength(1);
    expect(writesOwnerId(`await db.update(organizations).set({ name, ownerId }).where(x)`)).toHaveLength(1);
    expect(writesOwnerId(`await db.update(organizations).set({ name: organizations.ownerId })`)).toHaveLength(0);
    expect(writesOwnerId("sql`UPDATE organizations SET owner_id = ${u} WHERE id = ${o}`")).toHaveLength(1);
    expect(writesOwnerId("pool.query(`INSERT INTO organizations (name, owner_id) VALUES ($1,$2)`)")).toHaveLength(1);
    expect(writesOwnerId(`await db.update(organizations).set({ name }).where(x)`)).toHaveLength(0);
  });
});
