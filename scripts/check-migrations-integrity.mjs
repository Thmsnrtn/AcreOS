#!/usr/bin/env node
// Migration integrity gate (lint:migrations).
//
//  1. CHECKSUMS  every migrations/*.sql is pinned in
//     scripts/ratchets/migration-checksums.json. An edited, unlisted or
//     missing file fails: applied migrations are history, so a change is a NEW
//     file. `--write` appends NEW files only; it never rewrites a recorded hash.
//  2. DESTRUCTIVE  DROP TABLE/COLUMN/…, TRUNCATE, DELETE FROM, ALTER COLUMN …
//     TYPE, SET NOT NULL, RENAME, ADD COLUMN … NOT NULL with no DEFAULT must
//     carry `-- destructive-reviewed: <why> | rollback: <how>`, in each
//     migrations/*.sql file AND in each scripts/migrate.mjs statement (read via
//     its own `--list-statements`, the real runtime list). Pre-existing ones are
//     grandfathered by hash/name; a grandfather entry nothing matches is stale
//     and fails (the list only shrinks).
//
// `--root <dir>` points at another tree and `--statements <json>` replaces the
// migrate.mjs listing (both for tests). Exit 0 = pass, 1 = findings.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { destructiveClasses, hasReviewMarker } from "./lib/migration-classify.mjs";

const argv = process.argv.slice(2);
const arg = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
const ROOT = path.resolve(arg("--root") || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const REGISTER = path.join(ROOT, "scripts/ratchets/migration-checksums.json");
const sha = (b) => createHash("sha256").update(b).digest("hex");

// Population floors: a listing that silently shrinks must not read as clean.
const FLOOR_FILES = Number(arg("--floor-files") ?? 300);
const FLOOR_STATEMENTS = Number(arg("--floor-statements") ?? 2000);

const dir = path.join(ROOT, "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const hashes = Object.fromEntries(files.map((f) => [f, sha(readFileSync(path.join(dir, f)))]));

let reg = { files: {}, grandfatheredFiles: [], grandfatheredStatements: [] };
// Read once and treat ENOENT as "no register yet" (no check-then-read race).
let registerExisted = true;
try {
  reg = JSON.parse(readFileSync(REGISTER, "utf8"));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
  registerExisted = false;
}

let statements;
if (arg("--statements")) statements = JSON.parse(readFileSync(arg("--statements"), "utf8"));
else {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  statements = JSON.parse(
    execFileSync(process.execPath, [path.join(ROOT, "scripts/migrate.mjs"), "--list-statements"], { env, maxBuffer: 1 << 28 }).toString(),
  );
}

if (argv.includes("--write")) {
  const first = !registerExisted;
  for (const f of files) if (!(f in reg.files)) reg.files[f] = hashes[f];
  if (first) {
    // One-time baseline: everything that exists today and is destructive.
    reg.grandfatheredFiles = files.filter((f) => destructiveClasses(readFileSync(path.join(dir, f), "utf8")).length > 0);
    reg.grandfatheredStatements = statements.filter((s) => destructiveClasses(s.text).length > 0).map((s) => s.sha256);
  }
  writeFileSync(REGISTER, JSON.stringify(reg, null, 1) + "\n");
  console.log(`[migrations] wrote ${REGISTER}: ${Object.keys(reg.files).length} file(s)${first ? ", baseline grandfathered lists created" : ", new files appended only"}`);
  process.exit(0);
}

const errors = [];
if (files.length < FLOOR_FILES) errors.push(`population: only ${files.length} migrations/*.sql found (floor ${FLOOR_FILES})`);
if (statements.length < FLOOR_STATEMENTS) errors.push(`population: only ${statements.length} migrate.mjs statements listed (floor ${FLOOR_STATEMENTS})`);

for (const f of files) {
  if (!(f in reg.files)) errors.push(`${f}: not in the checksum register — run \`node scripts/check-migrations-integrity.mjs --write\` (new files only)`);
  else if (reg.files[f] !== hashes[f]) errors.push(`${f}: changed after being recorded (applied migrations are history — add a NEW migration, do not edit)`);
}
for (const f of Object.keys(reg.files)) if (!(f in hashes)) errors.push(`${f}: recorded but missing on disk`);

const gf = new Set(reg.grandfatheredFiles);
for (const f of files) {
  const raw = readFileSync(path.join(dir, f), "utf8");
  const classes = destructiveClasses(raw);
  if (classes.length > 0 && !gf.has(f) && !hasReviewMarker(raw))
    errors.push(`${f}: destructive (${classes.join(", ")}) without \`-- destructive-reviewed: <why> | rollback: <how>\``);
}
for (const f of gf) {
  if (!(f in hashes)) errors.push(`grandfathered file ${f} no longer exists — remove it from the register`);
  else if (destructiveClasses(readFileSync(path.join(dir, f), "utf8")).length === 0) errors.push(`grandfathered file ${f} is no longer destructive — remove it from the register`);
}

const gs = new Set(reg.grandfatheredStatements);
const live = new Set(statements.map((s) => s.sha256));
for (const s of statements) {
  const classes = destructiveClasses(s.text);
  if (classes.length > 0 && !gs.has(s.sha256) && !hasReviewMarker(s.text))
    errors.push(`migrate.mjs statement #${s.index} destructive (${classes.join(", ")}) without a review marker: ${s.text.replace(/\s+/g, " ").slice(0, 100)}`);
}
for (const h of gs) if (!live.has(h)) errors.push(`grandfathered statement ${h.slice(0, 12)}… matches nothing in migrate.mjs — remove it from the register`);

if (errors.length > 0) {
  console.error(`[migrations] ${errors.length} finding(s):\n  - ${errors.join("\n  - ")}`);
  process.exit(1);
}
console.log(`[migrations] OK — ${files.length} files pinned (${gf.size} destructive grandfathered), ${statements.length} migrate.mjs statements (${gs.size} destructive grandfathered)`);
