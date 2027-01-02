/**
 * AcreOS WebSocket Server
 *
 * Real-time event broadcasting for:
 * - Market alerts (price shifts, new deals, rate changes)
 * - Deal Hunter matches
 * - Marketplace bids/offers
 * - Negotiation updates
 * - Team notifications
 * - System alerts
 */

import { WebSocketServer, WebSocket } from 'ws';
import { IncomingMessage, Server } from 'http';
import crypto from 'crypto';
import { db } from './db';
import { sql, and, eq } from 'drizzle-orm';
import { organizations, teamMembers } from '@shared/schema';
import { logger } from "./utils/logger";
import { isFounderEmail } from "./services/founder";
import { clock } from "./utils/clock";
import { checkFallbackTokenClaims } from "./auth/tokenClaims";
import { companyPersonKey, stillInCompany } from "./services/companyMembership";

/** Inline cookie parser — avoids requiring @types/cookie. */
function parseCookies(header: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    result[pair.slice(0, idx).trim()] = decodeURIComponent(
      pair.slice(idx + 1).trim().replace(/\+/g, ' ')
    );
  }
  return result;
}

/**
 * Validate a WebSocket upgrade request by verifying the session cookie.
 * Returns true if the Clerk __session JWT is valid and maps to
 * claimedUserId (our internal users.id, not the Clerk user id).
 * T-WS-AUTH: WebSocket connections must prove a valid server-side session.
 *
 * Previously this checked express-session + Passport (sess.passport.user).
 * The app migrated to Clerk in cycle 3 but this validator was missed,
 * which meant every WebSocket upgrade was rejected with 4003 and live
 * features silently fell back to polling. Now the __session JWT is
 * verified with CLERK_JWT_KEY (same flow as hydrateUser's fallback) and
 * the JWT's `sub` is mapped to our users table to compare against the
 * claimed id.
 */
interface WsSessionAuth {
  /** The authenticated user's own org membership was verified for the
   * claimed org. */
  isFounder: boolean;
}

/**
 * Verify the WebSocket handshake. Returns null (reject) unless ALL hold:
 *   1. the __session JWT is cryptographically valid and unexpired,
 *   2. its `sub` maps to a users row whose id === the claimed `?userId=`, and
 *   3. that user actually belongs to the claimed `?orgId=` — either they own
 *      the org (organizations.owner_id) or hold an ACTIVE team_members seat.
 *
 * (3) is the tenant boundary: without it a user with their OWN valid session
 * could pass any victim's `?orgId=` and be auto-subscribed to that org's live
 * event stream (audit F-23-1). This mirrors getOrCreateOrg's Reyna §2
 * discipline — the claimed org is trusted only after membership is verified.
 * On success, reports whether the user is the platform founder so the caller
 * can gate the founder-only `founder:activity` channel (audit F-23-2).
 */
async function validateWsSession(
  req: IncomingMessage,
  claimedUserId: string,
  claimedOrgId: number,
): Promise<WsSessionAuth | null> {
  try {
    const cookieHeader = req.headers.cookie || '';
    const cookies = parseCookies(cookieHeader);
    const sessionCookie = cookies['__session'];
    const jwtKey = process.env.CLERK_JWT_KEY;
    if (!sessionCookie || !jwtKey) return null;

    const [headerB64, payloadB64, sigB64] = sessionCookie.split('.');
    if (!headerB64 || !payloadB64 || !sigB64) return null;

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(headerB64 + '.' + payloadB64);
    if (!verifier.verify(jwtKey, sigB64, 'base64url')) return null;

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    const GRACE_PERIOD_MS = 30 * 1000;
    if (!payload.sub || payload.exp * 1000 <= clock.nowMs() - GRACE_PERIOD_MS) return null;
    // nbf / azp, as clerkMiddleware checks them. A no-op unless
    // AUTH_TOKEN_CLAIM_CHECKS is on (server/auth/tokenClaims.ts).
    if (!checkFallbackTokenClaims({ headerB64, payload }, clock.nowMs()).ok) return null;

    // Map Clerk user id → our users row. users.id is a varchar UUID and is the
    // value stored in organizations.owner_id / team_members.user_id.
    const result = await db.execute<{ id: string; email: string | null }>(
      sql`SELECT id, email FROM users WHERE clerk_user_id = ${payload.sub} LIMIT 1`
    );
    const row = result?.rows?.[0];
    if (!row) return null;

    // (2) the claimed userId must be this session's own user — prevents a
    // stolen cookie from authenticating as another user via the querystring.
    if (String(row.id) !== String(claimedUserId)) return null;

    // (3) the tenant boundary: the user must belong to the claimed org —
    // either they own it or hold an active team seat. Uses the Drizzle query
    // builder (typed, parameterized) rather than raw SQL.
    if (!Number.isFinite(claimedOrgId) || claimedOrgId <= 0) return null;
    const ownRows = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, claimedOrgId), eq(organizations.ownerId, String(row.id))))
      .limit(1);
    let member = ownRows.length > 0;
    if (!member) {
      const seatRows = await db
        .select({ orgId: teamMembers.organizationId })
        .from(teamMembers)
        .where(and(
          eq(teamMembers.organizationId, claimedOrgId),
          eq(teamMembers.userId, String(row.id)),
          eq(teamMembers.isActive, true),
        ))
        .limit(1);
      member = seatRows.length > 0;
    }
    if (!member) return null;

    return { isFounder: isFounderEmail(row.email ?? undefined) };
  } catch {
    return null;
  }
}

interface WSClient {
  id: string;
  ws: WebSocket;
  organizationId: number;
  // users.id is a varchar UUID (shared/models/auth.ts) — NOT numeric. This
  // is the recipient key for `user:{userId}` channels and must be compared
  // as a string; parseInt-ing a UUID silently corrupts the identity.
  userId: string;
  /** Whether the authenticated user is the platform founder — session-derived
   * at handshake, never client-asserted. Gates the founder:activity channel. */
  isFounder: boolean;
  subscribedChannels: Set<string>;
  lastPing: number;
}

interface WSEvent {
  type: string;
  channel: string;
  payload: Record<string, any>;
  timestamp: string;
}

// Channel naming conventions:
// org:{orgId}                 — org-wide events
// user:{userId}               — user-specific events
// deal:{dealId}               — deal-specific updates
// listing:{listingId}         — marketplace listing updates
// negotiation:{sessionId}     — negotiation real-time coaching
// market:{state}:{county}     — market intelligence for a county

// Maximum simultaneous WebSocket connections per server instance.
// Prevents connection exhaustion DoS. Fly.io scales horizontally so
// the effective global limit = MAX_WS_CONNECTIONS × replica count.
const MAX_WS_CONNECTIONS = parseInt(process.env.MAX_WS_CONNECTIONS ?? "1000", 10);

/**
 * How often an open connection is checked against the team again. Removing
 * someone closes their connections at once on this server, and on the others
 * when they share Redis; this covers the rest.
 */
const MEMBER_CHECK_MS = 45_000;

class AcreOSWebSocketServer {
  private wss: WebSocketServer | null = null;
  private clients: Map<string, WSClient> = new Map();
  private pingInterval: NodeJS.Timeout | null = null;
  private memberInterval: NodeJS.Timeout | null = null;

  initialize(httpServer: Server): void {
    this.wss = new WebSocketServer({ server: httpServer, path: '/ws' });

    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.handleConnection(ws, req);
    });

    // Ping clients every 30 seconds to keep connections alive
    this.pingInterval = setInterval(() => this.pingClients(), 30_000);
    this.memberInterval = setInterval(() => void this.dropFormerMembers(), MEMBER_CHECK_MS);

    logger.info('[WebSocket] Server initialized on /ws');
  }

  private async handleConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
    const clientId = crypto.randomUUID();

    // Extract claimed identity from query params (?orgId=X&userId=Y).
    // orgId is a numeric serial; userId is a varchar UUID and must stay a
    // string — parseInt would map it to NaN/partial and break both the
    // session check and the `user:{id}` channel it keys.
    const url = new URL(req.url || '/', 'http://localhost');
    const organizationId = parseInt(url.searchParams.get('orgId') || '0');
    const userId = (url.searchParams.get('userId') || '').trim();

    if (!organizationId || !userId) {
      ws.close(4001, 'Missing orgId or userId');
      return;
    }

    // Connection cap — reject if server is at max capacity
    if (this.clients.size >= MAX_WS_CONNECTIONS) {
      ws.close(4008, 'Server at capacity');
      return;
    }

    // T-WS-AUTH: Verify the session cookie AND that the user belongs to the
    // claimed org before accepting the connection (audit F-23-1). A rejected
    // membership check closes with the same 4003 as an invalid session.
    const auth = await validateWsSession(req, userId, organizationId);
    if (!auth) {
      ws.close(4003, 'Invalid session or org membership');
      return;
    }

    const client: WSClient = {
      id: clientId,
      ws,
      organizationId,
      userId,
      isFounder: auth.isFounder,
      subscribedChannels: new Set([
        `org:${organizationId}`,
        `user:${userId}`,
      ]),
      lastPing: clock.nowMs(),
    };

    this.clients.set(clientId, client);

    // Send connection confirmation
    this.sendToClient(client, {
      type: 'connected',
      channel: 'system',
      payload: { clientId, message: 'Real-time connection established' },
      timestamp: clock.now().toISOString(),
    });

    ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleClientMessage(client, msg);
      } catch {
        // ignore malformed messages
      }
    });

    ws.on('pong', () => {
      client.lastPing = clock.nowMs();
    });

    ws.on('close', () => {
      this.clients.delete(clientId);
    });

    ws.on('error', () => {
      this.clients.delete(clientId);
    });
  }

  private handleClientMessage(client: WSClient, msg: any): void {
    switch (msg.type) {
      case 'subscribe':
        if (msg.channel && this.isAllowedChannel(client, msg.channel)) {
          client.subscribedChannels.add(msg.channel);
          this.sendToClient(client, {
            type: 'subscribed',
            channel: msg.channel,
            payload: { channel: msg.channel },
            timestamp: clock.now().toISOString(),
          });
        }
        break;

      case 'unsubscribe':
        client.subscribedChannels.delete(msg.channel);
        break;

      case 'ping':
        this.sendToClient(client, {
          type: 'pong',
          channel: 'system',
          payload: {},
          timestamp: clock.now().toISOString(),
        });
        break;
    }
  }

  // Only allow subscribing to channels scoped to the client's own org/user.
  // Match the FULL id, not a prefix: `channel.startsWith('org:'+id)` would let
  // org 1 subscribe to `org:19`/`org:100` and receive their live streams
  // (audit F-17-1 completeness pass). Broadcasts use exactly `org:${id}` /
  // `user:${id}` (websocket.ts:358/365/402); the trailing-colon form keeps any
  // future `org:${id}:sub` channel scoped without reopening the prefix hole.
  private isAllowedChannel(client: WSClient, channel: string): boolean {
    const orgId = `org:${client.organizationId}`;
    if (channel === orgId || channel.startsWith(`${orgId}:`)) return true;
    const userId = `user:${client.userId}`;
    if (channel === userId || channel.startsWith(`${userId}:`)) return true;
    // Entity channels must be org-scoped to prevent cross-org data leakage
    const orgPrefix = `${client.organizationId}:`;
    if (channel.startsWith(`deal:${orgPrefix}`)) return true;
    if (channel.startsWith(`listing:${orgPrefix}`)) return true;
    if (channel.startsWith(`negotiation:${orgPrefix}`)) return true;
    // Market channels are public (no org-specific data)
    if (channel.startsWith('market:')) return true;
    // Founder activity is the platform-wide agent/founder event stream and
    // legitimately aggregates every org — so it is gated on the session-derived
    // founder flag, never open to any authenticated client (audit F-23-2, the
    // DEFECT-0022 residue: this branch previously returned true unconditionally).
    if (channel === 'founder:activity') return client.isFounder === true;
    return false;
  }

  private sendToClient(client: WSClient, event: WSEvent): void {
    if (client.ws.readyState === WebSocket.OPEN) {
      try {
        client.ws.send(JSON.stringify(event));
      } catch {
        this.clients.delete(client.id);
      }
    }
  }

  private pingClients(): void {
    const now = clock.nowMs();
    for (const [id, client] of this.clients) {
      // Remove clients that haven't responded to ping in 90 seconds
      if (now - client.lastPing > 90_000) {
        client.ws.terminate();
        this.clients.delete(id);
        continue;
      }
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.ping();
      }
    }
  }

  /** Close a person's connections to one company. Their other companies stay open. */
  disconnectMember(organizationId: number, userId: string): void {
    for (const client of [...this.clients.values()]) {
      if (client.organizationId === organizationId && client.userId === userId) this.drop(client);
    }
  }

  /** Taken off the list first: a slow peer must not be sent anything while the close is on its way. */
  private drop(client: WSClient): void {
    this.clients.delete(client.id);
    client.ws.close(4003, 'No longer in this company');
  }

  /** Close every connection whose person has left the company it is open for. */
  private async dropFormerMembers(): Promise<void> {
    const open = [...this.clients.values()];
    if (open.length === 0) return;
    try {
      const current = await stillInCompany(open);
      for (const client of open) {
        if (!current.has(companyPersonKey(client))) this.drop(client);
      }
    } catch (err) {
      // Nobody is cut off because the database did not answer; asked again next time.
      logger.warn('[WebSocket] Could not check open connections against the team', { metadata: { error: err instanceof Error ? err.message : String(err) } });
    }
  }

  /**
   * Broadcast an event to all clients subscribed to a channel.
   */
  broadcast(channel: string, type: string, payload: Record<string, any>, to?: (userId: string, organizationId: number) => boolean): void {
    const event: WSEvent = {
      type,
      channel,
      payload,
      timestamp: clock.now().toISOString(),
    };

    for (const client of this.clients.values()) {
      if (client.subscribedChannels.has(channel) && (!to || to(client.userId, client.organizationId))) {
        this.sendToClient(client, event);
      }
    }
  }

  /**
   * Send an event to all clients of a specific organization.
   */
  broadcastToOrg(organizationId: number, type: string, payload: Record<string, any>, to?: (userId: string) => boolean): void {
    this.broadcast(`org:${organizationId}`, type, payload, to);
  }

  /**
   * Send an event to a specific user, about one organization. Someone who
   * belongs to several has a socket open per organization they are looking at,
   * and only the ones in this organization are sent it.
   */
  sendToUser(organizationId: number, userId: string, type: string, payload: Record<string, any>): void {
    this.broadcast(`user:${userId}`, type, payload, (_userId, socketOrgId) => socketOrgId === organizationId);
  }

  /**
   * Broadcast a market alert to all orgs watching a county.
   */
  broadcastMarketAlert(state: string, county: string, alert: Record<string, any>): void {
    this.broadcast(`market:${state}:${county}`, 'market_alert', alert);
  }

  /**
   * Broadcast a negotiation update to parties in a session.
   */
  broadcastNegotiationUpdate(sessionId: number, update: Record<string, any>): void {
    this.broadcast(`negotiation:${sessionId}`, 'negotiation_update', update);
  }

  /**
   * Broadcast a marketplace event (new bid, offer accepted, etc.).
   */
  broadcastListingEvent(listingId: number, type: string, payload: Record<string, any>): void {
    this.broadcast(`listing:${listingId}`, type, payload);
  }

  /**
   * Broadcast a founder notification (briefing, agent event, approval request).
   * Phase C: Pushes to founder:activity channel for real-time dashboard updates.
   */
  broadcastFounderEvent(type: string, payload: Record<string, any>): void {
    this.broadcast('founder:activity', type, payload);
  }

  /**
   * Broadcast an agent collaboration event.
   * Phase E: Inter-agent messages, delegations, consensus updates.
   */
  broadcastAgentEvent(organizationId: number, type: string, payload: Record<string, any>): void {
    this.broadcast(`org:${organizationId}`, `agent:${type}`, payload);
    this.broadcast('founder:activity', `agent:${type}`, payload);
  }

  getConnectionCount(): number {
    return this.clients.size;
  }

  getConnectionsForOrg(organizationId: number): number {
    let count = 0;
    for (const client of this.clients.values()) {
      if (client.organizationId === organizationId) count++;
    }
    return count;
  }

  shutdown(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
    }
    if (this.memberInterval) {
      clearInterval(this.memberInterval);
    }
    for (const client of this.clients.values()) {
      client.ws.close();
      // A peer that never answers the close frame would hold its socket — and
      // the HTTP server's close() — open; cut it after a short grace.
      const ws = client.ws;
      setTimeout(() => ws.terminate(), 500).unref?.();
    }
    this.clients.clear();
    this.wss?.close();
  }
}

export const wsServer = new AcreOSWebSocketServer();
