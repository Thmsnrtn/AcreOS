/**
 * Every read of the Pax conversation and message tables is classified.
 *
 * A Pax conversation is private to the person who had it (2026-12-21). The
 * routes prove it against a database in paxChatsArePrivate.realdb.test.ts; this
 * file holds the POPULATION: a read of either table anywhere under server/ that
 * is not in the register fails until someone decides who it shows the text to.
 *
 * Shapes counted, on comment-stripped source: a Drizzle `.from(…)` or join of
 * either table under its own name or an import alias, a forOrg() read, the relational
 * `query.<table>.`, and raw SQL after FROM or JOIN, spelled out or interpolated.
 * The count per file is exact, so a second read added to a registered file
 * fails too. Each class has its own check below.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
const ROOT = path.resolve(__dirname, "../..");
const TABLES = { aiConversations: "ai_conversations", aiMessages: "ai_messages" } as const;

type Class =
  /** Filtered to the signed-in person in the statement, or on a conversation just proven theirs. */
  | "own"
  /** One person's own data under a privacy request. */
  | "subject"
  /** RangeMeridian's own quality and safety jobs, and founder-only reports. No customer reads the result. */
  | "platform";

const REGISTER: Record<string, { reads: number; class: Class; why: string }> = {
  "server/storage/aiRepo.ts": { reads: 5, class: "own", why: "the customer's list, open, messages and delete, each on organization AND user" },
  "server/routes-ai.ts": { reads: 1, class: "own", why: "the rating route's ownership subquery" },
  "server/ai/executive.ts": { reads: 1, class: "own", why: "getMessages, on the conversation getOrCreateConversation just proved is this person's" },
  "server/routes-founder-chat.ts": { reads: 6, class: "own", why: "the founder's own founder-chat threads, on the founder's user id" },
  "server/jobs/morningBrief.ts": { reads: 2, class: "own", why: "finds the founder's own default thread to write their brief into" },
  "server/services/privacy/dsarExporters.ts": { reads: 3, class: "subject", why: "a data-subject export of that person's conversations and, since 2026-12-29, the messages they wrote in them; Pax's replies are left out" },
  "server/services/paxLearning.ts": { reads: 2, class: "platform", why: "learnFromRating, on a message whose rater was already proven to own it; stores an excerpt under pax_feedback, which no person's recall reads" },
  "server/services/pax/continuousAudit.ts": { reads: 5, class: "platform", why: "the safety audit; findings are read on founder-only routes" },
  "server/services/pax/alignmentDetectors.ts": { reads: 1, class: "platform", why: "a count of replies" },
  "server/services/selfAssessmentAgent.ts": { reads: 1, class: "platform", why: "RangeMeridian's own agent looks for replies where Pax said it could not help" },
  "server/services/personalityDriftSampler.ts": { reads: 1, class: "platform", why: "scores the tone of sampled replies; reports scores to the founder" },
  "server/services/andrei/aiQualityAudit.ts": { reads: 1, class: "platform", why: "a count of replies with a fabrication warning" },
  "server/routes-pax-quality.ts": { reads: 2, class: "platform", why: "thumbs counts, behind requireFounder" },
};

function serverFiles(dir = "server", out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) serverFiles(rel, out);
    else if (/\.ts$/.test(e.name) && !/\.(test|spec|d)\.ts$/.test(e.name)) out.push(rel);
  }
  return out;
}

export function conversationReads(raw: string): number {
  if (!/aiConversations|aiMessages|ai_conversations|ai_messages/.test(raw)) return 0;
  const src = stripComments(raw);
  const names = new Set<string>(Object.keys(TABLES));
  for (const t of Object.keys(TABLES)) {
    for (const m of src.matchAll(new RegExp(`\\b${t}\\s*(?:\\bas\\b|:)\\s*([A-Za-z_$][\\w$]*)`, "g"))) names.add(m[1]);
  }
  const any = `(?:[\\w$]+\\s*\\.\\s*)?(?:${[...names].map((n) => n.replace(/[\\$]/g, "\\$&")).join("|")})`;
  const count = (re: RegExp) => [...src.matchAll(re)].length;
  return (
    count(new RegExp(`\\.(?:from|leftJoin|innerJoin|rightJoin|fullJoin)\\(\\s*${any}\\s*[,)]`, "g")) +
    count(new RegExp(`\\.(?:findById|existsById|listWhere)\\(\\s*${any}\\s*[,)]`, "g")) +
    count(/\bquery\s*\.\s*(?:aiConversations|aiMessages)\b/g) +
    count(new RegExp(`\\b(?:FROM|JOIN)\\s+(?:"?(?:${Object.values(TABLES).join("|")})"?\\b|\\$\\{\\s*${any}\\s*\\})`, "gi"))
  );
}

const files = serverFiles();
const readers = new Map(files.map((f) => [f, conversationReads(fs.readFileSync(path.join(ROOT, f), "utf8"))] as const).filter(([, n]) => n > 0));

describe("every reader of Pax conversations is classified", () => {
  it("reads the whole server tree", () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it("each file's reads match the register exactly", () => {
    const expected = Object.fromEntries(Object.entries(REGISTER).map(([f, r]) => [f, r.reads]));
    expect(
      Object.fromEntries(readers),
      "A read of ai_conversations / ai_messages was added or removed. A conversation is private to its person: filter it by user id, or record here who sees the text and why.",
    ).toEqual(expected);
  });

  it("no customer route file reads the tables outside the register, and platform readers are founder-only where they are routes", () => {
    for (const [f, r] of Object.entries(REGISTER)) {
      if (r.class !== "platform" || !f.startsWith("server/routes")) continue;
      const src = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
      const routes = [...src.matchAll(/\bapp\.(?:get|post|put|patch|delete)\(\s*"([^"]+)"/g)].map((m) => m[1]);
      expect(routes.length, f).toBeGreaterThan(0);
      expect(routes.every((p) => p.startsWith("/api/founder/")), f).toBe(true);
      expect(src.match(/\brequireFounder,/g)?.length ?? 0, f).toBeGreaterThanOrEqual(routes.length);
    }
  });

  it("every statement in the customer's repository names the person", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/storage/aiRepo.ts"), "utf8"));
    const perOrg = src.match(/eq\(aiConversations\.organizationId,/g)?.length ?? 0;
    const perUser = src.match(/eq\(aiConversations\.userId,/g)?.length ?? 0;
    expect(perOrg).toBeGreaterThanOrEqual(5);
    expect(perUser).toBe(perOrg);
    // The one read by id goes through forOrg, then compares the person.
    expect(src.match(/findById\(aiConversations, id\)/g)).toHaveLength(1);
    expect(src).toMatch(/const conversation = await forOrg\(organizationId\)\.findById\(aiConversations, id\);\s*return conversation\?\.userId === userId \? conversation : undefined;/);
  });

  it.each([
    ["a plain read", "db.select().from(aiMessages)"],
    ["a namespaced read", "db.select().from(schema.aiConversations)"],
    ["an aliased import", 'import { aiMessages as m } from "@shared/schema"; db.select().from(m);'],
    ["a destructured dynamic import", 'const { aiConversations: c } = await import("@shared/schema"); db.select().from(c);'],
    ["a join", "db.select().from(x).innerJoin(aiMessages, on)"],
    ["a forOrg read", "forOrg(orgId).findById(aiConversations, id)"],
    ["the relational API", "db.query.aiConversations.findMany()"],
    ["raw SQL", "db.execute(sql`select 1 from ai_messages`)"],
    ["interpolated SQL", "db.execute(sql`SELECT 1 FROM x JOIN ${aiMessages} ON true`)"],
  ])("canary — %s is counted once", (_what, code) => {
    expect(conversationReads(code)).toBe(1);
  });

  it("canary — a comment, a write and a type are not reads", () => {
    expect(conversationReads("// db.select().from(aiMessages)\ndb.insert(aiMessages).values(v); type T = typeof aiMessages;")).toBe(0);
  });
});
