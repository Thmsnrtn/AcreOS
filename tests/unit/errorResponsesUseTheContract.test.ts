/**
 * DEFECT-0050 round 4 — every error response the server writes goes through
 * the contract writer (`server/utils/errors.ts`: `sendError`,
 * `sendErrorWithFields`, `Errors.*`), so every 4xx/5xx JSON body carries
 * `{ error, message, statusCode }`.
 *
 * The defect this guards: a hand-written `res.status(4xx).json({...})` drifts.
 * Before round 4 the server shipped bodies with no `message` (the client's
 * `message ?? text` then showed raw JSON), with no `error` code, with a zod
 * `flatten()` OBJECT as `error`, and 500/503s that echoed `err.message`.
 *
 * The rule is stated over BEHAVIOUR, not over one spelling of it. A raw error
 * status can be written five ways, and every one is read here:
 *   res.status(422)   res.sendStatus(403)   res.writeHead(500, …)
 *   res.statusCode = 503                     res.status(someVariable)
 * — on a receiver named `res`, `response`, `resp` or `reply`. A status that is
 * not a LITERAL 2xx/3xx is a finding unless its file is in ALLOWED below with
 * exactly that many occurrences and a reason. A variable status counts as an
 * error status: the scanner cannot prove it is a success, so a person must.
 *
 * ALLOWED holds the surfaces that are deliberately NOT under the JSON error
 * contract: health probes, protocol envelopes (JSON-RPC MCP, the legacy MCP
 * tool envelope), pass-through and replay of another response's status,
 * plain-text / HTML / empty-bodied endpoints, and success-only variable
 * statuses. Counts are exact, so a new raw error status in a listed file
 * fails as loudly as one in an unlisted file, and a stale entry fails too.
 */
import { describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "..", "..");
const SERVER = join(ROOT, "server");

/** file (repo-relative) → exact count of non-success raw status writes, and why. */
const ALLOWED: Record<string, { count: number; why: string }> = {
  "server/utils/errors.ts": { count: 1, why: "the contract writer itself (writeErrorBody)" },
  "server/routes-health.ts": { count: 6, why: "health probes answer in the probe body shape load balancers read" },
  "server/routes-enhancements.ts": { count: 2, why: "health/probe endpoints: 503-or-200 with the health body" },
  "server/middleware/clerkProxy.ts": { count: 3, why: "pass-through of Clerk's own response status" },
  "server/middleware/idempotency.ts": { count: 1, why: "replays the cached status and body of the original response" },
  "server/api-v1/envelope.ts": { count: 1, why: "the public API v1 success envelope writer; status is a caller-passed success" },
  "server/routes-county-coverage.ts": { count: 1, why: "success-only variable status (200 already covered / 202 enqueued)" },
  "server/routes-team-readiness.ts": { count: 1, why: "success-only variable status (200 existing / 201 created)" },
  "server/routes-tax-researcher.ts": { count: 1, why: "success-only variable status (201 created / 200 existing)" },
  "server/routes-deliverability.ts": { count: 1, why: "an HTML page for an invalid or expired unsubscribe link" },
  "server/routes-rent-ledger.ts": { count: 1, why: "an HTML page for the tenant after the card page: 200, or 404 for a code that names nobody" },
  "server/routes-public-land.ts": { count: 1, why: "an HTML 404 page for a county guide with no data" },
  "server/routes-well-known.ts": { count: 2, why: "plain-text 404 for /.well-known files" },
  "server/static.ts": { count: 2, why: "plain-text / empty 404 for a missing static asset" },
  "server/metrics.ts": { count: 2, why: "Prometheus scrape endpoint: empty-bodied 401 and 500" },
  "server/routes-misc.ts": { count: 2, why: "Twilio inbound webhook answers Twilio in plain text" },
  "server/mcp-server.ts": { count: 2, why: "legacy MCP HTTP tool envelope { success, tool, error } read by agents" },
  "server/mcp/streamableHttp.ts": { count: 1, why: "JSON-RPC 2.0 error envelope (MCP streamable HTTP)" },
};

const RECEIVER = String.raw`\b(?:res|response|resp|reply)\s*\.\s*`;
const CALL_RX = new RegExp(RECEIVER + String.raw`(status|sendStatus|writeHead)\s*\(`, "g");
const ASSIGN_RX = new RegExp(RECEIVER + String.raw`statusCode\s*=(?!=)`, "g");
const SUCCESS_LITERAL = /^\s*[23]\d\d\s*$/;

interface RawStatusWrite {
  line: number;
  arg: string;
}

/** The first argument of the call whose `(` is at `open`. */
function firstArg(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    } else if (c === "," && depth === 1) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

/** Every status write in `src` (comments already stripped) that is not a literal 2xx/3xx. */
function rawErrorStatusWrites(src: string): { found: number; writes: RawStatusWrite[] } {
  const writes: RawStatusWrite[] = [];
  let found = 0;
  const lineOf = (i: number) => src.slice(0, i).split("\n").length;
  for (const m of src.matchAll(CALL_RX)) {
    found++;
    const open = m.index! + m[0].length - 1;
    const arg = firstArg(src, open).trim();
    // A zero-argument call is a READ (Puppeteer's `response.status()`), never a write.
    if (arg === "") continue;
    if (!SUCCESS_LITERAL.test(arg)) writes.push({ line: lineOf(m.index!), arg });
  }
  for (const m of src.matchAll(ASSIGN_RX)) {
    found++;
    const rest = src.slice(m.index! + m[0].length);
    const arg = rest.slice(0, rest.search(/[;\n]/)).trim();
    if (!SUCCESS_LITERAL.test(arg)) writes.push({ line: lineOf(m.index!), arg });
  }
  return { found, writes };
}

function serverFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "node_modules") continue;
      serverFiles(p, out);
    } else if (/\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(p);
    }
  }
  return out;
}

describe("the scanner reads every shape of a raw status write (canaries)", () => {
  const flagged = (src: string) => rawErrorStatusWrites(stripComments(src)).writes.length;

  it("flags a literal 4xx/5xx through .status()", () => {
    expect(flagged(`return res.status(422).json({ error: "x" });`)).toBe(1);
    expect(flagged(`res.status( 503 ).json({ message: m });`)).toBe(1);
  });
  it("flags a chained call split across lines", () => {
    expect(flagged(`res\n  .status(400)\n  .json({})`)).toBe(1);
  });
  it("flags a variable status — a person must prove it is a success", () => {
    expect(flagged(`res.status(gate.status).json(gate.body);`)).toBe(1);
    expect(flagged(`res.status(ok ? 200 : 503).json(body);`)).toBe(1);
  });
  it("flags sendStatus, writeHead and a statusCode assignment", () => {
    expect(flagged(`res.sendStatus(403);`)).toBe(1);
    expect(flagged(`res.writeHead(500, { "Content-Type": "text/plain" });`)).toBe(1);
    expect(flagged(`res.statusCode = 500; res.end();`)).toBe(1);
  });
  it("flags every receiver name it claims to read", () => {
    expect(flagged(`response.status(404).json({});`)).toBe(1);
    expect(flagged(`resp.status(404).json({});`)).toBe(1);
    expect(flagged(`reply.status(404).json({});`)).toBe(1);
  });
  it("does not flag literal successes, comparisons, or comments", () => {
    expect(flagged(`res.status(201).json(row); res.sendStatus(204); res.writeHead(200, {});`)).toBe(0);
    expect(flagged(`res.statusCode = 302;`)).toBe(0);
    expect(flagged(`if (res.statusCode === 500) log();`)).toBe(0);
    expect(flagged(`const s = response ? response.status() : null;`)).toBe(0);
    expect(flagged(`// res.status(500).json({ message: err.message })\n/* res.status(422) */`)).toBe(0);
  });
});

describe("DEFECT-0050: every error response goes through the contract writer", () => {
  it(
    "no raw 4xx/5xx or variable status outside the exact register",
    () => {
      const files = serverFiles(SERVER);
      // Population floor: a broken walk that reads nothing would pass vacuously.
      expect(files.length).toBeGreaterThan(1100);

      const perFile = new Map<string, RawStatusWrite[]>();
      let totalFound = 0;
      for (const f of files) {
        const rel = relative(ROOT, f).split("\\").join("/");
        const { found, writes } = rawErrorStatusWrites(stripComments(readFileSync(f, "utf8")));
        totalFound += found;
        if (writes.length) perFile.set(rel, writes);
      }
      // The scanner must be SEEING status writes: the server has hundreds of
      // literal-success ones. If this drops, the regex stopped matching.
      expect(totalFound).toBeGreaterThan(250);

      const problems: string[] = [];
      for (const [file, writes] of perFile) {
        const allowed = ALLOWED[file];
        if (!allowed) {
          for (const w of writes) problems.push(`${file}:${w.line}  status(${w.arg}) — use sendError / sendErrorWithFields / Errors.*`);
        } else if (writes.length !== allowed.count) {
          problems.push(
            `${file}: ${writes.length} raw error-status write(s), register says ${allowed.count} — ` +
              writes.map((w) => `:${w.line} (${w.arg})`).join(" "),
          );
        }
      }
      // Per-member vacuity: a register entry whose file no longer has its
      // writes is stale and must be removed, not left as silent headroom.
      for (const file of Object.keys(ALLOWED)) {
        if (!perFile.has(file)) problems.push(`${file}: in the register but has no raw error-status write — remove the entry`);
      }
      expect(problems, problems.join("\n")).toEqual([]);
    },
    REPO_SWEEP_TIMEOUT_MS,
  );

  it("the second-shape writer server/utils/apiError.ts stays deleted, and nothing imports it", () => {
    // It wrote { code, message, retryable } — a second error contract with no
    // importers — and was deleted by founder ruling (2026-12-17). Recreating it
    // under ANY name is caught by the exact register above: its raw
    // res.status().json() write would be an unlisted file. This pins the path
    // and the specifier, so the old module cannot come back by its own name.
    expect(existsSync(join(ROOT, "server/utils/apiError.ts"))).toBe(false);
    const importers = serverFiles(SERVER).filter((f) =>
      // Any module specifier naming it: `from "…"`, a bare side-effect
      // `import "…"`, a dynamic `import("…")` or a `require("…")`.
      /\b(?:from|import|require)\s*\(?\s*["'][^"']*\bapiError(?:\.[jt]s)?["']/.test(
        stripComments(readFileSync(f, "utf8")),
      ),
    );
    expect(importers.map((f) => relative(ROOT, f))).toEqual([]);
  });
});

describe("sendErrorWithFields keeps the contract on top", () => {
  it("writes the extra fields and the three contract keys, and a field cannot overwrite them", async () => {
    const { sendErrorWithFields } = await import("../../server/utils/errors");
    let status = 0;
    let body: Record<string, unknown> = {};
    const res = {
      status(s: number) {
        status = s;
        return this;
      },
      json(b: Record<string, unknown>) {
        body = b;
        return this;
      },
    };
    sendErrorWithFields(res as never, 429, "rate_limit_exceeded", "Slow down.", {
      retryAfter: 30,
      error: "spoofed",
      message: "spoofed",
      statusCode: 200,
    });
    expect(status).toBe(429);
    expect(body).toEqual({ retryAfter: 30, error: "rate_limit_exceeded", message: "Slow down.", statusCode: 429 });
  });
});
