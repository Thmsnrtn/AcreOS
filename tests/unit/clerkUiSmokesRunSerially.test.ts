/**
 * C1 (desk build spec 2026-12-17) — every workflow that signs in through
 * the REAL Clerk UI runs under ONE shared concurrency group, with
 * cancel-in-progress off, so the post-deploy smokes run serially.
 *
 * WHY
 * The post-deploy smoke stalls (the page parked on /auth#/factor-two) are
 * most consistent with Clerk frontend-API per-IP rate limits: the Clerk
 * sign-in smoke and the Pax shell smoke both fire on the same Deploy to
 * Staging completion, each in its OWN concurrency group, and both sign
 * the same +clerk_test account in from GitHub-hosted runners on shared
 * egress IPs. Nothing serialized them. The other half of the cure (C2) is
 * the named backoff in tests/helpers/factorTwoStallRetry.ts.
 *
 * POPULATION — derived, never listed by hand
 * A workflow is a Clerk-UI smoke when EITHER
 *   (a) its parsed YAML hands a job or step `secrets.E2E_USER_PASSWORD`
 *       (a password is only ever typed into the Clerk sign-in widget —
 *       backend-API fixtures use CLERK_SECRET_KEY instead), OR
 *   (b) it runs `playwright test --config <cfg>` where <cfg>'s testMatch
 *       spec imports the factor-two retry helper (the Clerk-UI sign-in
 *       path).
 * Both arms read parsed structure (YAML values, import declarations with
 * comments stripped), so a comment naming the secret or the helper cannot
 * pull a workflow in, and a new Clerk-UI smoke cannot stay out of the
 * group by being left off a list. The two known members are a floor:
 * if either stops being found, the derivation broke and the gate is red.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Reads every workflow file and the specs they run: a repo-wide sweep.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const WORKFLOWS = path.join(ROOT, ".github/workflows");
const SHARED_GROUP = "staging-clerk-ui-smokes";
const KNOWN_MEMBERS = ["clerk-signin-smoke.yml", "pax-shell-smoke.yml"];
const HELPER_IMPORT = /\bimport\b[\s\S]*?\bfrom\s+["'][./]+helpers\/factorTwoStallRetry["']/;

type Json = unknown;

/** Every string value anywhere in a parsed YAML document. */
function stringValues(node: Json, out: string[] = []): string[] {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const v of node) stringValues(v, out);
  else if (node && typeof node === "object") for (const v of Object.values(node)) stringValues(v, out);
  return out;
}

/** The spec file a Playwright config selects through `testMatch`. */
function specForConfig(configRel: string): string | null {
  const configPath = path.join(ROOT, configRel);
  if (!existsSync(configPath)) return null;
  const src = stripComments(readFileSync(configPath, "utf8"));
  const m = src.match(/testMatch:\s*["']([^"']+)["']/);
  if (!m) return null;
  const spec = path.join(path.dirname(configPath), m[1]);
  return existsSync(spec) ? spec : null;
}

interface Member {
  file: string;
  why: string[];
  concurrency: Json;
}

function clerkUiSmokes(): { members: Member[]; workflowsRead: number } {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
  const members: Member[] = [];
  for (const file of files) {
    const doc = yaml.load(readFileSync(path.join(WORKFLOWS, file), "utf8")) as Record<string, Json> | null;
    if (!doc) continue;
    const values = stringValues(doc);
    const why: string[] = [];
    if (values.some((v) => /\bsecrets\.E2E_USER_PASSWORD\b/.test(v))) why.push("E2E_USER_PASSWORD");
    for (const v of values) {
      for (const m of v.matchAll(/playwright\s+test\b[^\n]*?--config[ =](\S+)/g)) {
        const spec = specForConfig(m[1]);
        if (spec && HELPER_IMPORT.test(stripComments(readFileSync(spec, "utf8")))) {
          why.push(`runs ${path.relative(ROOT, spec)}`);
        }
      }
    }
    if (why.length) members.push({ file, why, concurrency: doc.concurrency });
  }
  return { members, workflowsRead: files.length };
}

describe("Clerk-UI smokes run serially (C1)", () => {
  const { members, workflowsRead } = clerkUiSmokes();

  it("reads the whole workflow directory and finds both known Clerk-UI smokes", () => {
    expect(workflowsRead).toBeGreaterThan(10);
    const found = members.map((m) => m.file);
    for (const known of KNOWN_MEMBERS) {
      expect(found, `${known} must be derived as a Clerk-UI smoke — the population derivation broke`).toContain(known);
    }
  });

  it("each known member is found by BOTH arms of the derivation (neither arm is vacuous)", () => {
    for (const known of KNOWN_MEMBERS) {
      const m = members.find((x) => x.file === known)!;
      expect(m.why, known).toContain("E2E_USER_PASSWORD");
      expect(m.why.some((w) => w.startsWith("runs ")), `${known}: ${m.why.join(", ")}`).toBe(true);
    }
  });

  it("every Clerk-UI smoke is in the one shared workflow-level group, with cancel-in-progress off", () => {
    for (const m of members) {
      const c = m.concurrency as { group?: Json; "cancel-in-progress"?: Json } | undefined;
      expect(c, `${m.file} (${m.why.join(", ")}) has no workflow-level concurrency`).toBeTruthy();
      expect(c!.group, `${m.file} must share the "${SHARED_GROUP}" group`).toBe(SHARED_GROUP);
      expect(
        c!["cancel-in-progress"],
        `${m.file}: cancel-in-progress must be false, or the second smoke cancels the first instead of queuing`,
      ).toBe(false);
    }
  });

  it("no job inside a Clerk-UI smoke opts out through a job-level concurrency group", () => {
    for (const m of members) {
      const doc = yaml.load(readFileSync(path.join(WORKFLOWS, m.file), "utf8")) as {
        jobs?: Record<string, { concurrency?: Json }>;
      };
      for (const [job, def] of Object.entries(doc.jobs ?? {})) {
        expect(def.concurrency, `${m.file} job ${job}`).toBeUndefined();
      }
    }
  });
});
