/**
 * Every customer surface that shows MODEL text renders it through
 * PaxMessageText — and a new one cannot skip it.
 *
 * Origin: a customer asked Pax "which lead first?" and read `**Call Carla…**`
 * and a literal `---`. Six surfaces printed `{msg.content}` raw; two more had
 * private copies of a markdown renderer (no links, no nesting, no streaming
 * safety). One shared component now owns it.
 *
 * POPULATION (explicit, per the three laws): SURFACES lists each customer
 * surface that renders assistant/model text. Each is asserted, on comment-
 * stripped source, to (a) import and mount <PaxMessageText>, (b) never print
 * `{streamingContent}` bare, and (c) print `{x.content}` only inside the
 * USER-first branch of a ternary (`role === "user" ? <p>{x.content}</p> : …`)
 * — i.e. only text the customer typed. A per-member vacuity assertion proves
 * each file really contains the shapes being judged.
 *
 * SWEEP: any other customer-side file under client/src that prints a
 * `.content` child AND names an assistant role must import the component, or
 * be in EXEMPT with a reason. Adding a ninth surface without either fails.
 *
 * EXEMPT_VERBATIM: PaxAskCard shows the FROZEN outbound draft (the exact bytes
 * that will be sent). Rendering markdown there would show bold where the
 * recipient receives asterisks — the card must stay literal.
 *
 * Mutations recorded (reverted after each red run):
 *   - command-center.tsx: assistant branch back to `<p>{msg.content}</p>` → red.
 *   - command-center.tsx: `{streamingContent}` printed bare → red.
 *   - property-analysis-chat.tsx: swap ternary so the RAW branch is assistant → red.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "..", "..");
const CLIENT = join(ROOT, "client", "src");

/** Customer surfaces that render model-authored text. */
const SURFACES = [
  "client/src/pages/command-center.tsx",
  "client/src/components/help/HelpPanel.tsx",
  "client/src/components/property-analysis-chat.tsx",
  "client/src/components/support-content.tsx",
  "client/src/components/support-tickets.tsx",
  "client/src/components/pax-copilot-rail.tsx",
  "client/src/pages/agent-detail.tsx",
] as const;

/** Files the sweep must not flag, each with the reason. */
const EXEMPT: Record<string, string> = {
  "client/src/pages/inbox.tsx": "SMS thread — text the counterparty and the customer wrote, not model output",
  "client/src/components/pax/PaxAskCard.tsx": "frozen outbound draft shown verbatim (see EXEMPT_VERBATIM)",
};

/** Customer-side only: founder/internal chat surfaces are a separate door. */
const FOUNDER_PATH = /(?:(?:^|\/)(?:founder|founder-chat|solene)(?:\/|\.|-)|\/founder[^/]*\.tsx$)/;

const read = (rel: string) => stripComments(readFileSync(join(ROOT, rel), "utf8"));

// CHILD position only (`>{x.content}`): a prop like `content={x.content}` is the component's input.
const RAW_CONTENT = /(?<=>\s*)\{\s*(?:[A-Za-z_]\w*)\.content\s*\}/g;
const STREAMING_BARE = /(?<=>\s*)\{\s*streamingContent\s*\}/;
/** The only context allowed to print raw `.content`: the user-first branch. */
const USER_FIRST = /role\s*===\s*"user"(?:\s*\|\|\s*\w+\.role\s*===\s*"system")?\s*\?\s*\(?\s*</;

/**
 * Chat-message receivers. `nudge.content` in the rail is deliberately NOT here:
 * proactive nudges are templated strings (server/services/paxNudges.ts) built
 * from the customer's own lead/deal data, so they print literally.
 */
const MESSAGE_RECEIVER = /\b(?:msg|message|m)\.content\b/;

function rawPrintsOutsideUserBranch(src: string): number[] {
  const bad: number[] = [];
  for (const m of src.matchAll(RAW_CONTENT)) {
    if (!MESSAGE_RECEIVER.test(m[0])) continue;
    const before = src.slice(Math.max(0, (m.index ?? 0) - 700), m.index);
    // The nearest ternary head before the print must be the user-first one.
    const heads = [...before.matchAll(/role\s*===\s*"\w+"[^?]{0,60}\?\s*\(?\s*</g)];
    const last = heads[heads.length - 1]?.[0] ?? "";
    if (!USER_FIRST.test(last)) bad.push(m.index ?? 0);
  }
  return bad;
}

describe("customer model text — population", () => {
  for (const rel of SURFACES) {
    describe(rel, () => {
      const src = read(rel);

      it("vacuity: the file really contains an assistant-text render path", () => {
        // Either it mounts the component, or it would be judged on nothing.
        expect(src).toMatch(/<PaxMessageText\b/);
      });

      it("imports the shared component", () => {
        expect(src).toMatch(/import\s*\{\s*PaxMessageText\s*\}\s*from\s*"@\/components\/pax\/PaxMessageText"/);
      });

      it("never prints streamingContent bare", () => {
        expect(STREAMING_BARE.test(src)).toBe(false);
      });

      it("prints raw .content only in the user-first branch", () => {
        expect(rawPrintsOutsideUserBranch(src)).toEqual([]);
      });
    });
  }

  it("has no private markdown renderer left behind", () => {
    for (const rel of SURFACES) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/function\s+(PaxMarkdown|AnalysisMarkdown)\b/);
    }
  });

  it("the shared component never uses raw-HTML injection", () => {
    const src = read("client/src/components/pax/PaxMessageText.tsx");
    expect(src).not.toMatch(/dangerouslySetInnerHTML/);
    expect(src).not.toMatch(/innerHTML/);
  });

  it("the verbatim draft card stays literal", () => {
    const src = read("client/src/components/pax/PaxAskCard.tsx");
    expect(src).not.toMatch(/PaxMessageText/);
    expect(src).toMatch(/\{ask\.text\}/); // vacuity: the draft is still printed
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (p.endsWith(".tsx")) out.push(p);
  }
  return out;
}

describe("customer model text — sweep over client/src", () => {
  const files = walk(CLIENT).map((p) => relative(ROOT, p));

  it("reads a real population (floor)", () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it("no new customer file prints assistant content without the component", () => {
    const offenders: string[] = [];
    for (const rel of files) {
      if (FOUNDER_PATH.test(rel) || EXEMPT[rel] || (SURFACES as readonly string[]).includes(rel)) continue;
      const src = read(rel);
      const printsContent = RAW_CONTENT.test(src) || STREAMING_BARE.test(src);
      RAW_CONTENT.lastIndex = 0;
      const namesAssistant = /["'](assistant|agent)["']/.test(src);
      if (printsContent && namesAssistant && !/PaxMessageText/.test(src)) offenders.push(rel);
    }
    expect(offenders, "render model text through PaxMessageText, or add to EXEMPT with a reason").toEqual([]);
  });

  it("every EXEMPT entry still exists (no stale exemptions)", () => {
    for (const rel of Object.keys(EXEMPT)) expect(files).toContain(rel);
  });
});

/**
 * "0/5 messages this month" kept reading 0/5 after a turn. Measured, not
 * guessed: the SERVER counts correctly (`trackUsage(org.id, "ai_request")` on
 * POST /api/ai/chat/stream, read back by getMonthlyAiRequestCount), so the
 * count was never wrong — the Pax page badge's query ["/api/usage"] was only
 * ever invalidated by pull-to-refresh, and the rail's `done` handler
 * invalidated conversations but not usage. Stale query, not a wrong count.
 */
describe("usage badge refreshes when a Pax turn finishes", () => {
  const rail = read("client/src/components/pax-copilot-rail.tsx");
  const page = read("client/src/pages/pax.tsx");
  const doneBranch = rail.slice(rail.indexOf('data.type === "done"'), rail.indexOf('data.type === "error"'));

  it("vacuity: both ends are real", () => {
    expect(doneBranch.length).toBeGreaterThan(50);
    expect(page).toMatch(/queryKey:\s*\["\/api\/usage"\]/);
  });

  it("the rail's done branch invalidates the badge's own query key", () => {
    expect(doneBranch).toMatch(/invalidateQueries\(\{\s*queryKey:\s*\["\/api\/usage"\]/);
  });
});
