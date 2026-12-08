/**
 * Journey-proof harness — realdb rehearsal hooks.
 *
 * Two things a staging walk gets from the deployed system that a realdb
 * rehearsal has no process for:
 *
 * 1. THE WORKER. On staging the offer-mail transport runs every 5 minutes in
 *    the worker process (server/jobs/offerMailTransportJob.ts); a walk queues
 *    a letter and waits for the drain. A rehearsal has no worker, so
 *    `POST /__rehearsal/offer-mail-drain` runs ONE cycle of the same drain
 *    function the job calls. The drain is platform-wide (it claims queued
 *    letters across all orgs), so the hook REFUSES (409) when any other org
 *    has a queued letter: a rehearsal must never move another test's rows.
 *
 * 2. THE MODEL. On staging a Pax leg asks POST /api/ai/chat and the model
 *    chooses the tool; the receipt is the turn's own `toolCalls`. A rehearsal
 *    has no live model, so `POST /__rehearsal/pax-tool` dispatches the named
 *    tool through `executeTool` — the same dispatch the chat turn reaches —
 *    with origin "chat" and the walk's user. What this proves is the tool's
 *    real behaviour against a real database; what it does NOT prove is that a
 *    model chooses the tool. Specs that use it record `via` in the observation
 *    so the record says which.
 *
 * Mounted ONLY by the realdb driver (a spec lists this module in
 * `realdbRoutes`); it never ships in the server and staging has no such path.
 * Like every driver module, it imports server code lazily, after the
 * rehearsal test file's mocks are registered.
 */
import { Router } from "express";

const router = Router();

router.post("/offer-mail-drain", async (req: any, res) => {
  try {
    const orgId = Number(req.organizationId);
    const { pool } = await import("../../../server/db");
    const foreign = await pool.query(
      `SELECT count(*)::int AS n FROM offer_letters WHERE status = 'queued' AND organization_id <> $1`,
      [orgId],
    );
    const n = Number(foreign.rows[0]?.n ?? 0);
    if (n > 0) {
      res.status(409).json({ error: "FOREIGN_QUEUED_LETTERS", message: `${n} queued offer letter(s) belong to other orgs; the rehearsal will not drain them` });
      return;
    }
    const { drainQueuedOfferLetters } = await import("../../../server/services/settlementRail/offerMailTransport");
    const summary = await drainQueuedOfferLetters();
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: "REHEARSAL_HOOK_FAILED", message: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/pax-tool", async (req: any, res) => {
  try {
    const name = String(req.body?.name ?? "");
    const args = (req.body?.args ?? {}) as Record<string, unknown>;
    if (!name) {
      res.status(400).json({ error: "TOOL_NAME_REQUIRED", message: "name is required" });
      return;
    }
    const { executeTool } = await import("../../../server/ai/tools");
    const result = await executeTool(name, args, req.organization, { origin: "chat", userId: req.user?.id });
    res.json({ toolCalls: [{ name, args, result }], via: "executeTool (realdb rehearsal hook, no model)" });
  } catch (err) {
    res.status(500).json({ error: "REHEARSAL_HOOK_FAILED", message: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
