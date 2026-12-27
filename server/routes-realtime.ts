import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from './types/request';
import { realtimeAlertWords, realtimeAlertsService } from './services/realtimeAlerts';
import { aboutVisibleTo } from './services/noticeLeadScope';
import { leadViewerForRequest } from './utils/assignedLeadScope';
import { wsServer } from './websocket';
import { requireOpenAIClient } from './utils/openaiClient';
import { logger } from './utils/logger';
import { effectiveTierFor } from './services/effectiveTier';
import { Errors } from './utils/errors';
import { refusePaxCredits } from "./utils/firstRunRefusals";
import { paxTurnFunding, reservePaxTurn, settlePaxTurn, type PaxTurnCharge } from "./services/paxTurnFunding";
import { paxTurnScope } from "./services/paxTurnContext";
import { meteredChatCompletion } from "./services/aiSpendGuard";

const router = Router();


function getUser(req: Request) {
  const user = req.user;
  if (!user) throw new Error('User not found');
  return user;
}

// ============================
// COMMAND PALETTE AI
// ============================

/**
 * POST /realtime/ask
 * Body: { message: string }
 * Answers a natural language question about the user's real estate business.
 * Returns a reply and optionally an action path to navigate to.
 */
router.post('/ask', paxTurnScope(), async (req: AuthenticatedRequest, res: Response) => {
  let paxCharge: PaxTurnCharge | null = null;
  try {
    const { message } = req.body;
    if (!message || typeof message !== 'string') {
      return Errors.badRequest(res, 'message is required');
    }

    // A Pax turn (founder decisions 2026-10-12/17): only the credit lane is
    // charged — atomically, before the AI call — and an undelivered turn is
    // refunded below. Included, own-key and founder turns take nothing.
    const org = req.organization;
    if (org) {
      const lane = await paxTurnFunding(org.id, { isFounder: req.isFounder });
      const reservation = await reservePaxTurn(org.id, lane, { description: 'Command palette AI query', markTurn: true });
      if (!reservation.ok) {
        return refusePaxCredits(res, {
          ...reservation.refusal,
          subscriptionTier: effectiveTierFor(org),
          byokAvailable: undefined,
        });
      }
      paxCharge = reservation.charge;
    }

    const systemPrompt = `You are an expert AI assistant built into Eighty Chains, a real estate management platform.
You help real estate professionals with:
- Finding and evaluating properties
- Managing leads and deals
- Understanding market conditions
- Portfolio optimization
- Seller financing and note investing
- Negotiation strategies
- Campaign and marketing optimization

When the user asks a question, give a concise, actionable answer (2-4 sentences max).
If the answer relates to a specific feature, suggest a navigation path.

Available app paths:
/leads, /properties, /deals, /finance, /portfolio, /campaigns, /deal-hunter,
/marketplace, /academy, /negotiation, /portfolio-optimizer, /avm, /market-intelligence,
/cash-flow, /land-credit, /radar, /vision-ai, /compliance, /command-center

Respond with JSON: { "reply": "...", "actionPath": "/path or null", "actionLabel": "Button label or null" }`;

    const completion = await meteredChatCompletion(requireOpenAIClient(), {
      model: 'openai/gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: message },
      ],
      max_tokens: 300,
      temperature: 0.4,
      response_format: { type: 'json_object' },
    }, { taskType: "command_palette", orgId: org.id, origin: "customer" });

    const raw = completion.choices[0].message.content || '{}';
    let parsed: any = {};
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      parsed = { reply: raw, actionPath: null, actionLabel: null };
    }

    // No reply text is not an answer. It used to become a canned "I can help
    // with that" line settled as DELIVERED, so a credit-lane turn paid for a
    // placeholder. Now the turn is settled undelivered (refunded on the credit
    // lane) and the palette shows the failure. A non-JSON reply is still the
    // model's own words and is delivered as before.
    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    if (!reply) {
      if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "empty model reply" });
      paxCharge = null;
      return Errors.serviceUnavailable(res, "Pax couldn't produce an answer this time. Try again.");
    }

    if (paxCharge) await settlePaxTurn(paxCharge, { delivered: true, metadata: { feature: "command_palette" } });
    paxCharge = null;
    res.json({
      reply,
      actionPath: parsed.actionPath || null,
      actionLabel: parsed.actionLabel || null,
    });
  } catch (err) {
    if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "command palette AI failed" });
    Errors.internal(res, err);
  }
});

// ============================
// REAL-TIME ALERTS
// ============================

/** The alerts a member limited to their assigned leads may see: the whole queue, read by the rule. Null for everyone else. */
async function alertsForLimitedMember(req: Request) {
  const viewer = await leadViewerForRequest(req as AuthenticatedRequest);
  if (!viewer.scope) return null;
  const orgId = req.organization.id;
  return aboutVisibleTo(orgId, viewer, realtimeAlertsService.getAlerts(orgId, 100), (alert) => ({ kind: 'payload', data: realtimeAlertWords(alert) }));
}

/**
 * GET /realtime/alerts
 * Returns recent notifications for the current org.
 */
router.get('/alerts', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const limit = Math.min(100, parseInt(req.query.limit as string || '20'));
    const theirs = await alertsForLimitedMember(req);
    if (theirs) return res.json({ alerts: theirs.slice(0, limit), unreadCount: theirs.filter((a) => !a.read).length });
    const alerts = realtimeAlertsService.getAlerts(org.id, limit);
    const unreadCount = realtimeAlertsService.getUnreadCount(org.id);
    res.json({ alerts, unreadCount });
  } catch (err) {
    Errors.internal(res, err);
  }
});

/**
 * POST /realtime/alerts/mark-read
 * Body: { alertIds: string[] }
 */
router.post('/alerts/mark-read', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { alertIds } = req.body;
    // Every input refusal is decided here, before anything runs, with fixed
    // copy. markRead itself only flips flags on an in-memory queue, so
    // anything that throws past this point is a server fault: it answers 500
    // and is logged, never 400 with the thrown text as the "reason".
    if (!Array.isArray(alertIds)) {
      return Errors.badRequest(res, 'alertIds must be an array');
    }
    if (!alertIds.every((id: unknown) => typeof id === 'string')) {
      return Errors.badRequest(res, 'alertIds must be an array of alert id strings');
    }
    // An alert they may not see is, to them, not there: like an unknown id, it is left alone.
    const theirs = await alertsForLimitedMember(req);
    realtimeAlertsService.markRead(org.id, theirs ? alertIds.filter((id: string) => theirs.some((a) => a.id === id)) : alertIds);
    res.json({ success: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

/**
 * GET /realtime/alerts/count
 * Returns unread notification count (lightweight polling endpoint).
 */
router.get('/alerts/count', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const theirs = await alertsForLimitedMember(req);
    const count = theirs ? theirs.filter((a) => !a.read).length : realtimeAlertsService.getUnreadCount(org.id);
    res.json({ count });
  } catch (err) {
    Errors.internal(res, err);
  }
});

/**
 * GET /realtime/stats
 * WebSocket + alert system stats (for admin monitoring).
 */
router.get('/stats', async (req: Request, res: Response) => {
  try {
    if ((await leadViewerForRequest(req as AuthenticatedRequest)).scope) {
      return Errors.forbidden(res, "These figures are not about your leads, and your access covers the leads assigned to you.");
    }
    const stats = realtimeAlertsService.getStats();
    res.json({ stats });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// The Academy certification endpoints (/certifications/stats, /check and
// /verify/:code) were deleted 2026-12-16 with the certification service, by
// founder ruling (DEFECT-0127 KILL executed, desk relay 7754622081).

export default router;
