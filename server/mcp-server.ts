/**
 * AcreOS MCP (Model Context Protocol) Server
 *
 * Exposes AcreOS data as callable tools for power users' AI workflows.
 *
 * POST /api/mcp/execute
 * Auth: Bearer token — must match organization's API key stored in
 *       organizationIntegrations (provider = "mcp_api_key") or the
 *       organization's own slug-derived token until dedicated API key support lands.
 *
 * Rate limit: 100 requests / hour per org (tracked in-memory, reset hourly).
 */

import type { Request, Response } from 'express';
import crypto from 'crypto';
import { db } from './db';
import { storage } from './storage';
import {
  listDealsForMcp,
  listLeadsForMcp,
  listPropertiesForMcp,
  mcpBookCounts,
  mcpRowLimit,
  tallyTotal,
} from './storage/mcpBookReads';
import { organizationIntegrations, organizations } from '../shared/schema';
import { eq, and } from 'drizzle-orm';
import { sendError } from "./utils/errors";
import { clock } from "./utils/clock";

// ─── Rate Limiter ─────────────────────────────────────────────────────────────

interface RateLimitBucket {
  count: number;
  resetAt: number; // epoch ms
}

const rateLimitMap = new Map<number, RateLimitBucket>();
const RATE_LIMIT_MAX = 100;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function checkRateLimit(orgId: number): { allowed: boolean; remaining: number; resetAt: number } {
  const now = clock.nowMs();
  let bucket = rateLimitMap.get(orgId);

  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimitMap.set(orgId, bucket);
  }

  if (bucket.count >= RATE_LIMIT_MAX) {
    return { allowed: false, remaining: 0, resetAt: bucket.resetAt };
  }

  bucket.count += 1;
  return { allowed: true, remaining: RATE_LIMIT_MAX - bucket.count, resetAt: bucket.resetAt };
}

// ─── API Key Auth ─────────────────────────────────────────────────────────────

async function resolveOrgFromApiKey(bearerToken: string): Promise<number | null> {
  if (!bearerToken) return null;

  // Look up in organizationIntegrations where provider = 'mcp_api_key'
  // and the apiKey credential matches
  try {
    const integrations = await db
      .select()
      .from(organizationIntegrations)
      .where(
        and(
          eq(organizationIntegrations.provider, 'mcp_api_key'),
          eq(organizationIntegrations.isEnabled, true)
        )
      );

    // Compare the raw key bytes with timingSafeEqual, so the first differing
    // byte does not show in the response time. timingSafeEqual needs equal
    // lengths; a length mismatch is refused first, which reveals only the
    // key's length. Only the plaintext `apiKey` is a credential; a stored
    // ciphertext (`credentials.encrypted`) is not, and is never accepted as
    // one. G-1 internal review (2026-12-08).
    const presented = Buffer.from(bearerToken, "utf8");
    for (const integration of integrations) {
      const creds = integration.credentials as { apiKey?: unknown } | null;
      const storedKey = typeof creds?.apiKey === "string" ? creds.apiKey : "";
      if (!storedKey) continue;
      const stored = Buffer.from(storedKey, "utf8");
      if (stored.length !== presented.length) continue;
      if (crypto.timingSafeEqual(presented, stored)) {
        return integration.organizationId;
      }
    }
  } catch {
    // fall through
  }

  return null;
}

// ─── Tool Definitions ─────────────────────────────────────────────────────────

type ToolParams = Record<string, any>;

/** The legacy runner's list bound: default 50, at most 200. */
const legacyLimit = (limit: unknown) => Math.min(mcpRowLimit(limit, 50), 200);

async function runTool(
  toolName: string,
  params: ToolParams,
  orgId: number
): Promise<unknown> {
  switch (toolName) {
    // The three lists read the whole book (DEFECT-0171): a status filter
    // applied to the newest 5000 rows could only find what the cap kept.
    // Newest first, at most 200, as before.
    case 'get_leads': {
      const { status, limit = 50 } = params;
      return (await listLeadsForMcp(orgId, status ? String(status) : undefined, legacyLimit(limit))).rows;
    }

    case 'get_properties': {
      const { status, limit = 50 } = params;
      return (await listPropertiesForMcp(orgId, status ? String(status) : undefined, legacyLimit(limit))).rows;
    }

    case 'get_deals': {
      const { stage, limit = 50 } = params;
      return (await listDealsForMcp(orgId, stage ? String(stage) : undefined, legacyLimit(limit))).rows;
    }

    case 'get_market_prediction': {
      const { state, county } = params;
      if (!state) throw new Error('state is required');
      // Delegate to predictions service if available; otherwise return a stub
      try {
        // @ts-expect-error -- dynamic import; module may not exist at compile time
        const { predictionsService } = await import('./services/predictionsService');
        const prediction = await predictionsService.getMarketPrediction(state, county);
        return prediction;
      } catch {
        return {
          state,
          county: county ?? null,
          trend: 'unknown',
          note: 'Market prediction service unavailable',
        };
      }
    }

    case 'get_portfolio_summary': {
      // Counted and summed in SQL over every row (DEFECT-0171); the
      // capped lists reported the newest 5000 as the book.
      const book = await mcpBookCounts(orgId);
      const sumWhere = (byStatus: Record<string, number>, keep: (status: string) => boolean) =>
        Object.entries(byStatus).reduce((s, [status, n]) => (keep(status) ? s + n : s), 0);

      return {
        totalLeads: tallyTotal(book.leadsByStatus),
        activeLeads: sumWhere(book.leadsByStatus, (st) => !['closed', 'dead', 'converted'].includes(st)),
        totalProperties: tallyTotal(book.propertiesByStatus),
        ownedProperties: book.propertiesByStatus.owned ?? 0,
        totalDeals: tallyTotal(book.dealsByStatus),
        openDeals: sumWhere(book.dealsByStatus, (st) => !['closed', 'cancelled'].includes(st)),
        closedDeals: book.dealsByStatus.closed ?? 0,
        totalRevenueUsd: book.closedDealRevenue,
      };
    }

    case 'create_lead': {
      const { firstName, lastName, email, phone, address, state, source } = params;
      if (!firstName && !lastName) {
        throw new Error('At least firstName or lastName is required');
      }
      const newLead = await storage.createLead({
        organizationId: orgId,
        firstName: firstName ?? '',
        lastName: lastName ?? '',
        email: email ?? null,
        phone: phone ?? null,
        address: address ?? null,
        state: state ?? null,
        source: source ?? 'mcp_api',
        status: 'new',
      });
      return newLead;
    }

    default:
      throw new Error(`Unknown tool: ${toolName}. Available tools: get_leads, get_properties, get_deals, get_market_prediction, get_portfolio_summary, create_lead`);
  }
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function mcpHandler(req: Request, res: Response): Promise<void> {
  // 1. Extract Bearer token
  const authHeader = req.headers.authorization ?? '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!bearerToken) {
    sendError(res, 401, "UNAUTHORIZED", 'Missing Bearer token in Authorization header');
    return;
  }

  // 2. Resolve org from API key
  const orgId = await resolveOrgFromApiKey(bearerToken);
  if (!orgId) {
    sendError(res, 401, "UNAUTHORIZED", 'Invalid API key');
    return;
  }

  // 3. Rate limit check
  const rateCheck = checkRateLimit(orgId);
  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX));
  res.setHeader('X-RateLimit-Remaining', String(rateCheck.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.floor(rateCheck.resetAt / 1000)));

  if (!rateCheck.allowed) {
    res.status(429).json({
      error: 'Rate limit exceeded',
      resetAt: new Date(rateCheck.resetAt).toISOString(),
    });
    return;
  }

  // 4. Parse request body
  const { tool, params = {}, orgId: bodyOrgId } = req.body ?? {};

  if (!tool || typeof tool !== 'string') {
    sendError(res, 400, "BAD_REQUEST", 'tool (string) is required in request body');
    return;
  }

  // orgId in body must match the key's org if provided
  if (bodyOrgId !== undefined && Number(bodyOrgId) !== orgId) {
    sendError(res, 403, "FORBIDDEN", 'orgId in body does not match API key organization');
    return;
  }

  // 5. Execute tool
  const startedAt = clock.nowMs();
  try {
    const result = await runTool(tool, params, orgId);

    // 6. Log execution to activity log
    try {
      await storage.logActivity({
        organizationId: orgId,
        action: 'mcp_execution',
        entityType: 'mcp_tool',
        entityId: 0,
        description: `MCP tool executed: ${tool}`,
        metadata: { tool, params, durationMs: clock.nowMs() - startedAt },
      });
    } catch {
      // Non-fatal: don't fail the request if activity logging fails
    }

    res.json({
      success: true,
      tool,
      result,
      executedAt: clock.now().toISOString(),
      durationMs: clock.nowMs() - startedAt,
    });
  } catch (err: any) {
    // Log failed execution
    try {
      await storage.logActivity({
        organizationId: orgId,
        action: 'mcp_execution_error',
        entityType: 'mcp_tool',
        entityId: 0,
        description: `MCP tool failed: ${tool} — ${err.message}`,
        metadata: { tool, params, error: err.message, durationMs: clock.nowMs() - startedAt },
      });
    } catch {
      // Non-fatal
    }

    res.status(400).json({
      success: false,
      tool,
      error: err.message,
    });
  }
}
