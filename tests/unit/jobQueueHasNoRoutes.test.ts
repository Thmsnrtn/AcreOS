/**
 * The job queue is for the server's own work. Nothing over HTTP adds a job to
 * it, or reads one. The screens that say whether background work is healthy
 * read /api/jobs/health, which has no job's contents.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
function files(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : e.name.endsWith(".ts") && !/\.test\.ts$/.test(e.name) ? [`${dir}/${e.name}`] : []);
}
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");

describe("the job queue has no routes", () => {
  it("only the server's own code uses the queue", () => {
    const users = files("server").filter((f) => {
      const raw = read(f);
      return /\/jobQueue["']/.test(raw) && /(?:from|import\()\s*["'][^"']*\/jobQueue["']/.test(stripComments(raw));
    });
    // A new name here must not be a file that answers requests.
    expect(users.sort()).toEqual([
      "server/ai/supportAgent.ts",
      "server/jobs/runScheduledJobs.ts",
      "server/services/leadScoreDecay.ts",
      "server/services/offerBatchService.ts",
      "server/services/paxLearning.ts",
    ]);
  });

  it("and the only jobs address left is the health one", () => {
    const addresses = files("server").flatMap((f) => {
      const raw = read(f);
      if (!raw.includes("/api/jobs")) return [];
      return [...stripComments(raw).matchAll(/["'`](\/api\/jobs(?![\w-])[^"'`]*)["'`]/g)].map((m) => m[1]);
    });
    expect([...new Set(addresses)]).toEqual(["/api/jobs/health"]);
  });
});
