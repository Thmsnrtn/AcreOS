/**
 * Per-route server-rendered <head> for public SPA pages.
 *
 * Registered inside registerRoutes — BEFORE serveStatic — so these handlers
 * win the URL for exactly the public content surfaces where the static shell's
 * one-size-fits-all head was costing free distribution:
 *
 *   /field-notes           — the autopilot's content archive
 *   /field-notes/:slug     — per-note title/description/OG + Article JSON-LD
 *                            carrying the FULL article text for crawlers
 *   /compare/:slug         — high-intent "X alternative" landers
 *   /learn/*               — statute-grade guide library
 *
 * Everything else (including "/", whose committed head is already correct)
 * still flows to the untouched shell. Fail-open by design: any error sends
 * the plain shell — a head-injection bug can never take a page down.
 */
import fs from "node:fs";
import { APP_ORIGIN } from "@shared/brand";
import path from "node:path";
import type { Express, Request, Response, NextFunction } from "express";
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db";
import { communityLetters } from "@shared/schema/etl";
import { logger } from "./utils/logger";
import {
  injectHead,
  headForFieldNote,
  headForFieldNotesArchive,
  headForCompare,
  headForLearnPath,
  headForParcelCheck,
  headForCalculator,
  headForPublicParcelReport,
  type HeadSpec,
} from "./services/seo/serverHead";
import { finalizeShellHtml } from "./static";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

const SHELL_CACHE_TTL_MS = 60_000;
let shellCache: { at: number; html: string } | null = null;

function resolveShellPath(): string | null {
  const candidates = [
    path.resolve(__dirname, "public", "index.html"),
    path.resolve(process.cwd(), "dist", "public", "index.html"),
    path.resolve(process.cwd(), "client", "index.html"),
  ];
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* next */ }
  }
  return null;
}

function loadShell(): string | null {
  if (shellCache && clock.nowMs() - shellCache.at < SHELL_CACHE_TTL_MS) return shellCache.html;
  const p = resolveShellPath();
  if (!p) return null;
  try {
    const html = fs.readFileSync(p, "utf8");
    shellCache = { at: clock.nowMs(), html };
    return html;
  } catch {
    return null;
  }
}

function baseUrl(): string {
  return (process.env.PUBLIC_BASE_URL || APP_ORIGIN).replace(/\/+$/, "");
}

function sendWithHead(res: Response, next: NextFunction, spec: HeadSpec): void {
  const shell = loadShell();
  if (!shell) return next(); // no shell resolvable (odd dev state) → SPA fallback
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  // finalizeShellHtml injects window.__ENV__ + stamps the CSP nonce — the
  // same finishing step the static catch-all and the /p report pages run.
  // Missing here (WS1 sweep, 2026-07-07), every SEO-headed page shipped a
  // shell with NO runtime env: production builds resolve the Clerk
  // publishable key at runtime, so main.tsx threw and these exact pages —
  // the ad-landing and SEO surfaces — rendered BLANK for real visitors.
  const nonce: string = (res.locals && res.locals.cspNonce) || "";
  res.send(finalizeShellHtml(injectHead(shell, spec, baseUrl()), nonce));
}

export function registerSeoHeadRoutes(app: Express): void {
  app.get("/field-notes", (_req: Request, res: Response, next: NextFunction) => {
    try {
      sendWithHead(res, next, headForFieldNotesArchive());
    } catch (err) {
      logger.warn("[seoHead] archive head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  app.get("/field-notes/:slug", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const [note] = await db
        .select({
          slug: communityLetters.slug,
          subject: communityLetters.subject,
          plainBody: communityLetters.plainBody,
          htmlBody: communityLetters.htmlBody,
          publishedAt: communityLetters.publishedAt,
        })
        .from(communityLetters)
        .where(and(eq(communityLetters.slug, routeParam(req.params.slug)), isNotNull(communityLetters.publishedAt)))
        .limit(1);
      if (!note) return next(); // unknown slug → SPA renders its own not-found
      sendWithHead(res, next, headForFieldNote(note));
    } catch (err) {
      logger.warn("[seoHead] field-note head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  app.get("/compare/:slug", (req: Request, res: Response, next: NextFunction) => {
    try {
      const slug = routeParam(req.params.slug);
      if (!/^acreos-vs-[a-z0-9-]+$/.test(slug)) return next();
      sendWithHead(res, next, headForCompare(slug));
    } catch (err) {
      logger.warn("[seoHead] compare head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  app.get(["/learn", "/learn/*learnPath"], (req: Request, res: Response, next: NextFunction) => {
    try {
      // Sanitize: only word/dash/slash paths get a synthesized head.
      if (!/^\/learn(\/[a-z0-9-]+)*$/.test(req.path)) return next();
      sendWithHead(res, next, headForLearnPath(req.path));
    } catch (err) {
      logger.warn("[seoHead] learn head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  // 2026-07 marketing audit: the proof surfaces. /tools/parcel-check is the
  // landing hero's own CTA and /p/ reports are built to be SHARED — both
  // unfurled as the generic shell card because only client-side <OpenGraph>
  // set their meta (invisible to non-JS scrapers).
  app.get("/tools/parcel-check", (_req: Request, res: Response, next: NextFunction) => {
    try {
      sendWithHead(res, next, headForParcelCheck());
    } catch (err) {
      logger.warn("[seoHead] parcel-check head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  app.get("/tools/calculator", (_req: Request, res: Response, next: NextFunction) => {
    try {
      sendWithHead(res, next, headForCalculator());
    } catch (err) {
      logger.warn("[seoHead] calculator head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  app.get("/p/:state/:county/:apn", (req: Request, res: Response, next: NextFunction) => {
    try {
      const state = routeParam(req.params.state);
      const county = routeParam(req.params.county);
      const apn = routeParam(req.params.apn);
      // Sanitize: URL-shaped identifiers only; anything odd → plain shell.
      if (!/^[a-z]{2}$/i.test(state) || !/^[a-z0-9-]{1,60}$/i.test(county) || !/^[a-zA-Z0-9.-]{1,40}$/.test(apn)) {
        return next();
      }
      sendWithHead(res, next, headForPublicParcelReport(state, county, apn));
    } catch (err) {
      logger.warn("[seoHead] parcel-report head failed — plain shell", err instanceof Error ? err : undefined);
      next();
    }
  });

  logger.info("[seoHead] per-route public heads registered (field-notes, compare, learn, tools, /p)");
}
