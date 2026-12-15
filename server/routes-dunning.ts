/**
 * T214 — Dunning Management Routes
 *
 * All routes require authentication + founder authorization (P1-5 fix).
 *
 * GET  /api/dunning/summary       — summary stats
 * GET  /api/dunning/cases         — list active dunning cases
 * POST /api/dunning/:id/retry     — manual retry a payment
 * POST /api/dunning/:id/cancel    — cancel a dunning case
 * POST /api/dunning/:id/resolve   — mark manually resolved
 * GET  /api/dunning/history       — historical resolved/failed cases
 */

import { Router, type Request, type Response } from "express";
import { dunningService } from "./services/dunning";
import { requireFounder } from "./auth";
import { Errors } from "./utils/errors";
import { routeParam } from "./utils/routeParams";

const router = Router();

// All dunning routes are founder-only — apply requireFounder to the entire router.
// isAuthenticated is already applied at the mount point in routes.ts.
router.use(requireFounder);

// retry / cancel / resolve: the service answers a refusal (no such case, no
// invoice, a declined retry) as { success: false, message } in a 200 body. All
// that reaches their catch is a database fault: a logged 500, never a 400
// carrying the driver's text (census: caughtErrorTextIsNotTheMessage).

router.get("/summary", async (req: Request, res: Response) => {
  try {
    const summary = await dunningService.getSummary();
    res.json(summary);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/cases", async (req: Request, res: Response) => {
  try {
    const status = req.query.status as string | undefined;
    const cases = await dunningService.getActiveCases(status);
    res.json({ cases });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/:id/retry", async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid ID");
    const result = await dunningService.retryPayment(id);
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/:id/cancel", async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid ID");
    const result = await dunningService.cancelCase(id);
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/:id/resolve", async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid ID");
    const { notes } = req.body;
    const result = await dunningService.resolveCase(id, notes);
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/history", async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? "50")), 200);
    const history = await dunningService.getHistory(limit);
    res.json({ cases: history });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
