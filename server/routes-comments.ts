/**
 * Contextual Team Comments Routes
 *
 * GET    /api/comments/:entityType/:entityId  — cursor-based, 20/page
 * POST   /api/comments/:entityType/:entityId  — create comment, parse @mentions, WebSocket broadcast
 * DELETE /api/comments/:id                    — own comments only
 */

import { Router, type Response } from "express";
import { z } from "zod";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import type { AuthenticatedRequest } from "./types/request";
import { Errors } from "./utils/errors";
import { db } from "./db";
import { entityComments, notifications, teamMembers } from "@shared/schema";
import { eq, and, lt, desc } from "drizzle-orm";
import { logger } from "./utils/logger";
import { routeParam } from "./utils/routeParams";
import { broadcastToOrgAbout } from "./services/orgBroadcast";
import { aboutVisibleTo, commentSubject, membersWhoMayBeTold, type LeadViewer, type NoticeSubject } from "./services/noticeLeadScope";
import { leadViewerForRequest } from "./utils/assignedLeadScope";

const router = Router();

const VALID_ENTITY_TYPES = ["lead", "deal", "property", "note"] as const;
const PAGE_SIZE = 20;
/** How many times the thread is read to fill one page for a member limited to their assigned leads. */
const MAX_READS = 10;
const RECORD_LABEL: Record<string, string> = { lead: "Lead", deal: "Deal", property: "Property", note: "Note" };

/**
 * Whether this person may see the record a thread is on (assigned-leads rule,
 * 2026-12-21). Always, for someone who is not limited to their own leads. For
 * someone who is, a record outside that and one that does not exist are the
 * same answer.
 */
async function maySeeRecord(orgId: number, viewer: LeadViewer, entityType: string, entityId: number): Promise<boolean> {
  return (await commentsVisibleTo(orgId, viewer, [{ entityType, entityId, content: "" }])).length > 0;
}

/** Of these comments, the ones this person may see: a comment can also name someone else's lead. */
function commentsVisibleTo<T extends Parameters<typeof commentSubject>[0]>(orgId: number, viewer: LeadViewer, rows: T[]): Promise<T[]> {
  return aboutVisibleTo(orgId, viewer, rows, commentSubject);
}

/** The current members these mentions name who may be told what the comment is about, and the names of those who may not. */
async function whoToNotify(orgId: number, mentions: string[], about: NoticeSubject) {
  const members = await db
    .select()
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.isActive, true)));
  const named = mentions.flatMap((mention) => members.find((m) => {
    const name = `${m.displayName || ""}`.toLowerCase().trim().replace(/\s+/g, "-");
    const username = (m.email || "").split("@")[0].toLowerCase();
    return name.includes(mention.toLowerCase()) || username === mention.toLowerCase();
  }) ?? []);
  const { told } = await membersWhoMayBeTold(orgId, named, about);
  const notNotified = [...new Set(named.filter((m) => !told.includes(m)).map((m) => m.displayName || m.email || "A team member"))];
  return { told, notNotified };
}

const createCommentSchema = z.object({
  content: z.string().min(1, "content is required").max(10000, "content too long"),
});

/**
 * Parse @mentions from comment content.
 * Handles: @name, @name-with-hyphen, @name_underscore
 */
function parseMentions(content: string): string[] {
  const mentionRegex = /@([a-zA-Z0-9_-]+)/g;
  const mentions: string[] = [];
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    const name = match[1];
    if (!mentions.includes(name)) {
      mentions.push(name);
    }
  }
  return mentions;
}

// GET /api/comments/:entityType/:entityId — cursor-based pagination
router.get("/:entityType/:entityId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = req.organization;
    const entityType = routeParam(req.params.entityType);
    const entityId = routeParam(req.params.entityId);
    const cursor = req.query.cursor ? parseInt(req.query.cursor as string) : undefined;

    if (!VALID_ENTITY_TYPES.includes(entityType as typeof VALID_ENTITY_TYPES[number])) {
      return Errors.badRequest(res, `invalid entity type, must be one of: ${VALID_ENTITY_TYPES.join(", ")}`);
    }

    const entityIdNum = parseInt(entityId);
    if (isNaN(entityIdNum)) return Errors.badRequest(res, "invalid entity ID");

    const viewer = await leadViewerForRequest(req);
    if (!(await maySeeRecord(org.id, viewer, entityType, entityIdNum))) return Errors.notFound(res, RECORD_LABEL[entityType]);

    const read = (before: number | undefined) =>
      db
        .select()
        .from(entityComments)
        .where(and(
          eq(entityComments.organizationId, org.id),
          eq(entityComments.entityType, entityType),
          eq(entityComments.entityId, entityIdNum),
          before ? lt(entityComments.id, before) : undefined,
        ))
        .orderBy(desc(entityComments.id))
        .limit(PAGE_SIZE + 1); // fetch one extra to check for next page

    // A limited member's thread is read on until their page is full. For everyone else the first read is it.
    const comments: Awaited<ReturnType<typeof read>> = [];
    let before = cursor;
    let unread = true;
    for (let n = 0; n < MAX_READS && unread && comments.length <= PAGE_SIZE; n++) {
      const rows = await read(before);
      unread = rows.length > PAGE_SIZE;
      before = rows.at(-1)?.id;
      comments.push(...(await commentsVisibleTo(org.id, viewer, rows)));
    }

    const page = comments.slice(0, PAGE_SIZE);
    const hasMore = unread || comments.length > PAGE_SIZE;
    const nextCursor = !hasMore ? null : comments.length > PAGE_SIZE ? page[page.length - 1].id : (before ?? null);

    res.json({
      comments: page,
      nextCursor,
      hasMore,
    });
  } catch (err) {
    logger.error("failed to fetch comments", err instanceof Error ? err : undefined);
    Errors.internal(res, err);
  }
});

// POST /api/comments/:entityType/:entityId — create comment
router.post("/:entityType/:entityId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = req.organization;
    const user = req.user;
    const userId = (user as any)?.id ?? user?.id;
    const entityType = routeParam(req.params.entityType);
    const entityId = routeParam(req.params.entityId);

    if (!VALID_ENTITY_TYPES.includes(entityType as typeof VALID_ENTITY_TYPES[number])) {
      return Errors.badRequest(res, "invalid entity type");
    }

    const entityIdNum = parseInt(entityId);
    if (isNaN(entityIdNum)) return Errors.badRequest(res, "invalid entity ID");

    const parsed = createCommentSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const { content } = parsed.data;

    const viewer = await leadViewerForRequest(req);
    if (!(await maySeeRecord(org.id, viewer, entityType, entityIdNum))) return Errors.notFound(res, RECORD_LABEL[entityType]);

    // Parse @mentions
    const mentions = parseMentions(content);

    const [comment] = await db.insert(entityComments).values({
      organizationId: org.id,
      entityType,
      entityId: entityIdNum,
      userId: String(userId),
      content: content.trim(),
      mentions,
    }).returning();

    // As commentSubject, written out: orgWideSendsAreClassed.test.ts reads who a live message is for from the source.
    const about = { kind: "payload", data: { entityType, entityId: entityIdNum, content }, madeBy: comment.userId } as const;

    // Who each mention names, and of them who may see what the comment is about.
    // The author is told who was not notified; the comment itself is posted either way.
    let notNotified: string[] = [];
    if (mentions.length > 0) {
      try {
        const { told, notNotified: left } = await whoToNotify(org.id, mentions, about);
        notNotified = left;

        // Create their notifications (non-blocking)
        setImmediate(async () => {
          try {
            for (const member of told) {
              await db.insert(notifications).values({
                organizationId: org.id,
                userId: member.userId,
                type: "mention",
                title: `You were mentioned in a ${entityType} comment`,
                message: content.length > 100 ? content.slice(0, 100) + "..." : content,
                metadata: { entityType, entityId: entityIdNum, commentId: comment.id },
              }).catch(() => {});
            }
          } catch (err) {
            logger.error("mention notification failed", err instanceof Error ? err : undefined);
          }
        });
      } catch (err) {
        logger.error("mention notification failed", err instanceof Error ? err : undefined);
      }
    }

    // Live, to the people who may see the record the comment is on. Never throws.
    void broadcastToOrgAbout(
      org.id,
      about,
      "entity_comment",
      { entityType, entityId: entityIdNum, comment },
    );

    res.status(201).json({ comment, notNotified });
  } catch (err) {
    logger.error("failed to create comment", err instanceof Error ? err : undefined);
    Errors.internal(res, err);
  }
});

// DELETE /api/comments/:id — own comments only
router.delete("/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = req.organization;
    const user = req.user;
    const userId = String((user as any)?.id ?? user?.id);
    const commentId = parseInt(routeParam(req.params.id));

    if (isNaN(commentId)) return Errors.badRequest(res, "invalid comment ID");

    // Verify ownership
    const [existing] = await db
      .select()
      .from(entityComments)
      .where(and(eq(entityComments.id, commentId), eq(entityComments.organizationId, org.id)))
      .limit(1);

    const viewer = await leadViewerForRequest(req);
    if (!existing || !(await maySeeRecord(org.id, viewer, existing.entityType, existing.entityId))) return Errors.notFound(res, "Comment");

    if (existing.userId !== userId) {
      return Errors.forbidden(res, "can only delete your own comments");
    }

    await db.delete(entityComments).where(and(eq(entityComments.id, commentId), eq(entityComments.organizationId, org.id)));

    res.json({ success: true });
  } catch (err) {
    logger.error("failed to delete comment", err instanceof Error ? err : undefined);
    Errors.internal(res, err);
  }
});

export { parseMentions };
export default router;
