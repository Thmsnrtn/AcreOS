/**
 * No workflow spends model credit on an automatic trigger.
 *
 * Founder direction, 2026-12-08: OpenRouter should cost nothing before there
 * are customers. The day after the eval key was added (2026-12-07 13:02Z), the
 * AI eval ran 20 measured, billed runs on its own: on every PR push touching
 * the AI paths and on every train branch. eval.yml is now manual-only.
 *
 * This holds the rule over the whole POPULATION, not over eval.yml alone: it
 * parses every workflow under .github/workflows, finds each one whose jobs hand
 * a model-provider secret to a step, and requires that workflow's triggers to
 * be manual (`workflow_dispatch`) and nothing else. The secret is found in the
 * PARSED document, so a comment naming the key (realism-audit.yml has one)
 * is not a reference, and a workflow that adds the key under any trigger
 * other than a person pressing "Run workflow" goes red here.
 *
 * Lifting it once there are customers is a founder decision. Change the
 * allowed trigger set here in the same commit, and say why.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import yaml from "js-yaml";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

const ROOT = path.resolve(__dirname, "../..");
const DIR = path.join(ROOT, ".github/workflows");

/** Secrets that buy model calls. A new provider key belongs in this pattern. */
const MODEL_SECRET = /\bsecrets\.(AI_INTEGRATIONS_OPENROUTER_API_KEY|OPENROUTER_[A-Z0-9_]*|ANTHROPIC_[A-Z0-9_]*|OPENAI_[A-Z0-9_]*)\b/;

const ALLOWED_TRIGGERS = ["workflow_dispatch"];

function strings(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const n of node) strings(n, out);
  else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) { out.push(k); strings(v, out); }
  return out;
}

function triggers(wf: Record<string, unknown>): string[] {
  // js-yaml reads `on:` as the string key "on"; a YAML 1.1 loader would read true.
  const on = (wf.on ?? (wf as Record<string, unknown>)["true"]) as unknown;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === "object") return Object.keys(on);
  return [];
}

const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
const parsed = files.map((f) => ({ file: f, wf: yaml.load(fs.readFileSync(path.join(DIR, f), "utf8")) as Record<string, unknown> }));
const spenders = parsed.filter(({ wf }) => strings(wf.jobs ?? {}).some((s) => MODEL_SECRET.test(s)));

describe("model spend is never automatic", () => {
  vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

  it("reads every workflow", () => {
    expect(files.length).toBeGreaterThanOrEqual(25);
    for (const { file, wf } of parsed) expect(triggers(wf).length, `${file} has no readable triggers`).toBeGreaterThan(0);
  });

  it("finds the eval workflow among the spenders (the scan is not vacuous)", () => {
    expect(spenders.map((s) => s.file)).toContain("eval.yml");
  });

  it("a comment naming a model key is not a spender", () => {
    const realism = parsed.find((p) => p.file === "realism-audit.yml");
    expect(realism).toBeDefined();
    expect(fs.readFileSync(path.join(DIR, "realism-audit.yml"), "utf8")).toMatch(/AI_INTEGRATIONS_OPENROUTER_API_KEY/);
    expect(spenders.map((s) => s.file)).not.toContain("realism-audit.yml");
  });

  it.each(spenders.map((s) => [s.file, s.wf] as const))("%s runs only when a person dispatches it", (_file, wf) => {
    expect(triggers(wf)).toEqual(ALLOWED_TRIGGERS);
  });
});
