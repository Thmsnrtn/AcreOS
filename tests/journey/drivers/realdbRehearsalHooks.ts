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
import rateLimit from "express-rate-limit";

const router = Router();

// A rehearsal makes a handful of calls; anything more is not a rehearsal.
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: false, legacyHeaders: false }));

/**
 * The ONLY tools the hook dispatches: the land family's reads and its one
 * record change, each mapped to a LITERAL name with ONLY numeric ids, and
 * the notes and tax book reads (get_notes, get_tax_certificates), which the
 * hook dispatches with NO arguments — the walk reads the whole book, the
 * same call the staging Pax turn receipts. A request never chooses an
 * arbitrary tool or passes free-form arguments — the hook is a stand-in for
 * the model choosing one of these, not a general tool gateway.
 */
function rehearsalToolCall(body: unknown): { name: string; args: Record<string, number> } | null {
  const b = (body ?? {}) as { name?: unknown; args?: Record<string, unknown> };
  const id = (key: string): number | null => {
    const n = Number(b.args?.[key]);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  switch (b.name) {
    case "get_parcel_passport": {
      const propertyId = id("property_id");
      return propertyId ? { name: "get_parcel_passport", args: { property_id: propertyId } } : null;
    }
    case "get_land_payoff_quote": {
      const noteId = id("note_id");
      return noteId ? { name: "get_land_payoff_quote", args: { note_id: noteId } } : null;
    }
    case "mark_land_listing_listed": {
      const listingId = id("listing_id");
      return listingId ? { name: "mark_land_listing_listed", args: { listing_id: listingId } } : null;
    }
    case "get_notes":
      return { name: "get_notes", args: {} };
    case "get_tax_certificates":
      return { name: "get_tax_certificates", args: {} };
    default:
      return null;
  }
}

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
  } catch {
    res.status(500).json({ error: "REHEARSAL_HOOK_FAILED", message: "the rehearsal hook failed; see the test output" });
  }
});

router.post("/pax-tool", async (req: any, res) => {
  try {
    const call = rehearsalToolCall(req.body);
    if (!call) {
      res.status(400).json({ error: "UNSUPPORTED_REHEARSAL_TOOL", message: "the rehearsal dispatches only the land tools (numeric ids) and the notes/tax book reads (no arguments)" });
      return;
    }
    const { name, args } = call;
    const { executeTool } = await import("../../../server/ai/tools");
    const result = await executeTool(name, args, req.organization, { origin: "chat", userId: req.user?.id });
    res.json({ toolCalls: [{ name, args, result }], via: "executeTool (realdb rehearsal hook, no model)" });
  } catch {
    res.status(500).json({ error: "REHEARSAL_HOOK_FAILED", message: "the rehearsal hook failed; see the test output" });
  }
});

export default router;
