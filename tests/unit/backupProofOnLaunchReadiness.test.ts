/**
 * Launch readiness carries the backup restore proof — the one checklist item
 * that reads evidence a backup restores, not just that a secret exists.
 *
 * `backup_verified` was written weekly and read by nothing, though its schema
 * comment said founder surfaces could read it. The launch checklist said
 * nothing about backups at all, so "ready" could be reported over a database
 * with no restorable copy anywhere.
 *
 * Part 1 drives the pure decision through every state. Part 2 pins the route:
 * the launch-readiness handler serves the loaded item, and a fault is a 500,
 * not a zero score over an empty list. The loader's query is proven against a
 * real database in backupProofOnLaunchReadiness.realdb.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { backupReadiness, type BackupProofRow } from "../../server/services/backupReadiness";

const { item: backupReadinessItem, maxAgeDays: BACKUP_PROOF_MAX_AGE_DAYS } = backupReadiness;

const NOW = new Date("2027-03-10T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
const row = (over: Partial<BackupProofRow> = {}): BackupProofRow => ({
  status: "verified",
  verifiedAt: daysAgo(2),
  error: null,
  maxDriftPct: 0.4,
  ...over,
});

describe("backupReadinessItem — five honest states", () => {
  it("the window is the weekly cadence plus a day of grace", () => {
    expect(BACKUP_PROOF_MAX_AGE_DAYS).toBe(8);
  });

  it("is a critical item with a stable key", () => {
    const item = backupReadinessItem(null, row(), NOW);
    expect(item.key).toBe("backups_restore_proven");
    expect(item.priority).toBe("critical");
  });

  it("not configured → incomplete, and the help is the job registry's own reason", () => {
    const reason = "DB_BACKUP_S3_BUCKET unset — founder must provision the backup bucket";
    // Even a fresh passing proof cannot complete it: with no destination now,
    // tonight's backup goes nowhere.
    const item = backupReadinessItem(reason, row(), NOW);
    expect(item.status).toBe("incomplete");
    expect(item.helpText).toBe(reason);
    expect(item.description).toMatch(/No off-machine backups/);
  });

  it("configured, no proof yet → incomplete", () => {
    const item = backupReadinessItem(null, null, NOW);
    expect(item.status).toBe("incomplete");
    expect(item.description).toMatch(/no restore has been proven yet/);
  });

  it("latest proof failed → incomplete, with its date and its error", () => {
    const item = backupReadinessItem(
      null,
      row({ status: "failed", verifiedAt: daysAgo(1), error: "crown-jewel parity out of tolerance" }),
      NOW,
    );
    expect(item.status).toBe("incomplete");
    expect(item.description).toContain("FAILED on 2027-03-09");
    expect(item.helpText).toContain("crown-jewel parity out of tolerance");
  });

  it("a failed proof with no error text still says so, and does not invent one", () => {
    const item = backupReadinessItem(null, row({ status: "failed", error: null }), NOW);
    expect(item.status).toBe("incomplete");
    expect(item.helpText).toMatch(/recorded no error text/);
  });

  it("a passing proof older than the window → incomplete: the proof has stopped", () => {
    const item = backupReadinessItem(null, row({ verifiedAt: daysAgo(BACKUP_PROOF_MAX_AGE_DAYS + 1) }), NOW);
    expect(item.status).toBe("incomplete");
    expect(item.description).toMatch(/has stopped running/);
    expect(item.description).toContain(`${BACKUP_PROOF_MAX_AGE_DAYS + 1} days old`);
  });

  it("the window edge: exactly the max age still counts", () => {
    expect(backupReadinessItem(null, row({ verifiedAt: daysAgo(BACKUP_PROOF_MAX_AGE_DAYS) }), NOW).status).toBe("complete");
  });

  it("a recent passing proof → complete, naming the date and the drift it measured", () => {
    const item = backupReadinessItem(null, row({ verifiedAt: daysAgo(3), maxDriftPct: 1.234 }), NOW);
    expect(item.status).toBe("complete");
    expect(item.description).toContain("2027-03-07");
    expect(item.description).toContain("1.23%");
  });

  it("a passing proof with no drift figure claims none", () => {
    const item = backupReadinessItem(null, row({ maxDriftPct: null }), NOW);
    expect(item.status).toBe("complete");
    expect(item.description).not.toMatch(/drift/);
  });

  it("only 'verified' completes — any other status is not a proof", () => {
    for (const status of ["skipped_config", "running", ""]) {
      expect(backupReadinessItem(null, row({ status }), NOW).status, status).toBe("incomplete");
    }
  });
});

describe("the launch-readiness route serves it", () => {
  const admin = stripComments(readFileSync(resolve(__dirname, "../../server/routes-admin.ts"), "utf8"));
  const start = admin.indexOf('"/api/founder/launch-readiness"');
  const end = admin.indexOf("api.get(", start + 10);
  const handler = admin.slice(start, end);

  it("the handler is found (vacuity guard)", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(handler).toContain("const items = [");
  });

  it("loads the item from the real loader and puts THAT object in the items list", () => {
    const loaded = handler.match(/const\s+(\w+)\s*=\s*await\s+backupReadiness\.load\(\s*\)/);
    expect(loaded, "the handler never awaits backupReadiness.load()").toBeTruthy();
    const name = loaded![1];
    const items = handler.slice(handler.indexOf("const items = ["), handler.indexOf("];", handler.indexOf("const items = [")));
    expect(items, `the loaded ${name} is not an element of items`).toMatch(new RegExp(`(^|[\\s,\\[])${name}\\s*,`, "m"));
    expect(handler).toMatch(/import\(\s*["']\.\/services\/backupReadiness["']\s*\)/);
  });

  it("a fault is a 500, never a zero score over an empty checklist", () => {
    expect(handler).not.toMatch(/score:\s*0\s*,\s*items:\s*\[\s*\]/);
    const catchBody = handler.slice(handler.lastIndexOf("catch"));
    expect(catchBody).toMatch(/Errors\.internal\(\s*res\s*,/);
  });
});
