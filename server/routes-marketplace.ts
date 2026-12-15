import { Router, type Request, type Response } from 'express';
import { marketplaceService, investorProfileEdits, MarketplaceRefusal, LISTING_TAX_HOLD_WHAT, type MarketplaceRefusalReason } from './services/marketplace';
import { taxHoldMessage } from './services/tax/landExit';
import { answerWriteFailure } from './utils/writeFailure';
import { matchmaking } from './services/matchmaking';
import { isAuthenticated } from './auth';
import { asyncHandler } from './middleware/asyncHandler';
import { db } from './db';
import { investorProfiles, organizations } from '@shared/schema';
import { eq, desc } from 'drizzle-orm';
import { Errors, sendError } from "./utils/errors";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

const router = Router();

/**
 * How each deliberate marketplace "no" is answered: copy and status written
 * here, never read off the thrown Error. Keyed by the reason type, so a reason
 * added to MarketplaceRefusalReason without an answer here fails `npm run check`.
 * (A lookup table, not a switch: this maps a reason to a reply; it dispatches
 * nothing.)
 */
const REFUSAL_ANSWERS: Record<MarketplaceRefusalReason, (res: Response, refusal: MarketplaceRefusal) => void> = {
  property_not_found: (res) => Errors.notFound(res, "Property"),
  listing_not_found: (res) => Errors.notFound(res, "Listing"),
  bid_not_found: (res) => Errors.notFound(res, "Bid"),
  tax_hold: (res, refusal) => {
    const held = refusal.facts.held ?? [];
    Errors.unprocessable(res, taxHoldMessage(LISTING_TAX_HOLD_WHAT, held), { redeemableDeedGate: true, held });
  },
  insufficient_credits: (res) =>
    Errors.paymentRequired(res, "Not enough credits for premium placement. It costs 5,000 credits.", { reason: "insufficient_credits" }),
  already_listed: (res) =>
    Errors.badRequest(res, "This property is already listed on the marketplace.", { reason: "already_listed" }),
  own_listing: (res) => Errors.badRequest(res, "You can't bid on your own listing.", { reason: "own_listing" }),
  listing_not_active: (res) =>
    Errors.badRequest(res, "This listing isn't active, so it can't take bids.", { reason: "listing_not_active" }),
  bid_not_positive: (res) => Errors.badRequest(res, "Enter a bid amount greater than $0.", { reason: "bid_not_positive" }),
  bid_too_low: (res, refusal) => {
    const highestBid = refusal.facts.highestBid;
    Errors.badRequest(
      res,
      typeof highestBid === "number"
        ? `Your bid must be higher than the current highest bid of $${highestBid.toLocaleString()}.`
        : "Your bid must be higher than the current highest bid.",
      { reason: "bid_too_low", highestBid },
    );
  },
  bid_not_pending: (res) => Errors.badRequest(res, "This bid has already been answered.", { reason: "bid_not_pending" }),
  no_accepted_bid: (res) =>
    Errors.badRequest(res, "Only the buyer whose bid the seller accepted can complete this sale.", { reason: "no_accepted_bid" }),
  accepted_bid_unusable: (res) =>
    Errors.badRequest(res, "The accepted bid has no usable amount, so this sale can't be completed.", { reason: "accepted_bid_unusable" }),
};

/**
 * How a marketplace write answers when it throws. A MarketplaceRefusal is
 * answered from REFUSAL_ANSWERS. Anything else is a fault: request-shaped
 * database failures answer 400 with fixed copy, everything else 500 (logged),
 * through `answerWriteFailure`.
 */
function answerMarketplaceFailure(res: Response, error: unknown, entity: string): void {
  if (error instanceof MarketplaceRefusal) {
    REFUSAL_ANSWERS[error.reason](res, error);
    return;
  }
  answerWriteFailure(res, error, entity);
}

// All marketplace routes require authentication + org

// =====================
// LISTINGS
// =====================

router.post('/listings', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { propertyId, ...data } = req.body;
    const listing = await marketplaceService.createListing(org.id, propertyId, data);
    res.json({ listing, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "listing");
  }
}));

router.get('/listings', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { minPrice, maxPrice, state, listingType, limit = '20', offset = '0' } = req.query;

    const listings = await marketplaceService.getListings({
      organizationId: org.id,
      status: 'active',
      listingType: listingType as string | undefined,
      minPrice: minPrice ? parseFloat(minPrice as string) : undefined,
      maxPrice: maxPrice ? parseFloat(maxPrice as string) : undefined,
      states: state ? [state as string] : undefined,
      limit: Math.min(parseInt(limit as string) || 20, 100), // Cap at 100 to prevent data scraping
      offset: parseInt(offset as string) || 0,
    });

    res.json({ listings });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.get('/listings/:id', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const listing = await marketplaceService.getListing(
      parseInt(routeParam(req.params.id)),
      org.id
    );
    if (!listing) {
      return sendError(res, 404, "NOT_FOUND", 'Listing not found');
    }
    res.json({ listing });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.delete('/listings/:id', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const listing = await marketplaceService.deactivateListing(org.id, parseInt(routeParam(req.params.id)));
    res.json({ listing, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "listing");
  }
}));

// =====================
// MY ACTIVITY
// =====================

router.get('/my/listings', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const listings = await marketplaceService.getMyListings(org.id);
    res.json({ listings });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.get('/my/bids', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const bids = await marketplaceService.getMyBids(org.id);
    res.json({ bids });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

// =====================
// BIDDING
// =====================

router.post('/listings/:id/bids', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { bidAmount, message, proposedTerms, bidType, partnershipSplit } = req.body;

    const bid = await marketplaceService.placeBid(
      org.id,
      parseInt(routeParam(req.params.id)),
      { bidAmount, message, proposedTerms, bidType, partnershipSplit }
    );

    // Notify seller about new bid
    try {
      const { emailService } = await import('./services/emailService');
      const listing = await marketplaceService.getListing(parseInt(routeParam(req.params.id)), org.id);
      if (listing) {
        const { storage: storageInst } = await import('./storage');
        const sellerOrgId = listing.listing?.sellerOrganizationId ?? (listing as any).sellerOrganizationId;
        if (sellerOrgId) {
          const sellerOrg = await storageInst.getOrganization(sellerOrgId);
          if (sellerOrg) {
            // Try to find the org owner email from the org name or founder email
            const orgEmail = (sellerOrg as any).email || process.env.FOUNDER_EMAIL;
            if (orgEmail) {
              await emailService.sendEmail({
                to: orgEmail,
                subject: `New bid on your listing — $${Number(bidAmount).toLocaleString()}`,
                html: `<p>A new bid of <strong>$${Number(bidAmount).toLocaleString()}</strong> has been placed on your marketplace listing.</p><p><a href="${process.env.APP_URL || ''}/marketplace">View in marketplace</a></p>`,
                text: `New bid of $${Number(bidAmount).toLocaleString()} on your listing. View at ${process.env.APP_URL || ''}/marketplace`,
              }).catch(() => {});
            }
          }
        }
      }
    } catch { /* email not configured — skip silently */ }

    res.json({ bid, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "bid");
  }
}));

router.get('/listings/:id/bids', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const listingId = parseInt(routeParam(req.params.id));
    // Only the listing's seller reads every bid; any other org reads only the
    // bids it placed itself. A visible (public) listing is not a licence to
    // read competitors' bid amounts, terms and identities.
    const listing = await marketplaceService.getListing(listingId, org.id);
    if (!listing) {
      return Errors.notFound(res, "Listing");
    }
    const bids = await marketplaceService.getBidsVisibleTo(listingId, org.id, listing.listing.sellerOrganizationId);
    res.json({ bids });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.post('/listings/:id/accept/:bidId', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const result = await marketplaceService.acceptBid(
      org.id,
      parseInt(routeParam(req.params.id)),
      parseInt(routeParam(req.params.bidId))
    );
    res.json(result);
  } catch (error) {
    answerMarketplaceFailure(res, error, "bid");
  }
}));

router.post('/bids/:id/accept', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const result = await marketplaceService.respondToBid(
      org.id,
      parseInt(routeParam(req.params.id)),
      'accept',
      { sellerResponse: req.body.message }
    );
    res.json(result);
  } catch (error) {
    answerMarketplaceFailure(res, error, "bid");
  }
}));

router.post('/bids/:id/reject', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const result = await marketplaceService.respondToBid(
      org.id,
      parseInt(routeParam(req.params.id)),
      'reject',
      { sellerResponse: req.body.reason }
    );
    res.json(result);
  } catch (error) {
    answerMarketplaceFailure(res, error, "bid");
  }
}));

router.post('/bids/:id/counter', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { amount, message } = req.body;
    const result = await marketplaceService.respondToBid(
      org.id,
      parseInt(routeParam(req.params.id)),
      'counter',
      { counterOffer: amount, sellerResponse: message }
    );
    res.json(result);
  } catch (error) {
    answerMarketplaceFailure(res, error, "bid");
  }
}));

// =====================
// TRANSACTIONS
// =====================

router.post('/transactions/complete', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    // salePrice is NO LONGER read from the request. The sale price — and with
    // it the platform fee — comes from the accepted bid, because a caller who
    // names the price of their own transaction names the fee too.
    const { listingId } = req.body;
    const transaction = await marketplaceService.completeTransaction(
      listingId,
      org.id
    );
    res.json({ transaction, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "transaction");
  }
}));

// =====================
// INVESTOR PROFILES
// =====================

router.get('/investor-profile', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const profile = await marketplaceService.getInvestorProfile(org.id);
    res.json({ profile });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.post('/investor-profile', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const profile = await marketplaceService.updateInvestorProfile(org.id, investorProfileEdits(req.body));
    res.json({ profile, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "investor profile");
  }
}));

// =====================
// ANALYTICS
// =====================

router.get('/stats', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const stats = await marketplaceService.getMarketplaceStats(org.id);
    res.json({ stats });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.get('/search', asyncHandler(async (req: Request, res: Response) => {
  try {
    const { keywords, minPrice, maxPrice, minAcres, maxAcres, sortBy, limit, offset } = req.query;
    const listings = await marketplaceService.searchListings({
      keywords: keywords as string | undefined,
      minPrice: minPrice ? parseFloat(minPrice as string) : undefined,
      maxPrice: maxPrice ? parseFloat(maxPrice as string) : undefined,
      minAcres: minAcres ? parseFloat(minAcres as string) : undefined,
      maxAcres: maxAcres ? parseFloat(maxAcres as string) : undefined,
      sortBy: sortBy as any,
      limit: limit ? parseInt(limit as string) : undefined,
      offset: offset ? parseInt(offset as string) : undefined,
    }, req.organization?.id);
    res.json({ listings });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

// =====================
// MATCHMAKING
// =====================

router.get('/matches', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const matches = await matchmaking.findMatchesForInvestor(org.id);
    res.json({ matches });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.get('/listings/:id/buyers', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const buyers = await matchmaking.findBuyersForListing(parseInt(routeParam(req.params.id)), org.id);
    res.json({ buyers });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

// =====================
// DEAL ROOMS
// =====================

router.post('/deal-rooms', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { listingId, sellerOrgId } = req.body;
    const dealRoom = await marketplaceService.createDealRoom(listingId, org.id, sellerOrgId);
    res.json({ dealRoom, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "deal room");
  }
}));

router.get('/deal-rooms/:id', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { dealRooms: drTable } = await import('@shared/schema');
    const { eq, or } = await import('drizzle-orm');
    const results = await db.select().from(drTable).where(eq(drTable.id, parseInt(routeParam(req.params.id)))).limit(1);
    if (results.length === 0) {
      return sendError(res, 404, "NOT_FOUND", 'Deal room not found');
    }
    const room = results[0] as any;
    // Task #2: IDOR prevention — only participants (buyer or seller) can access a deal room
    if (room.buyerOrganizationId !== org.id && room.sellerOrganizationId !== org.id) {
      return sendError(res, 404, "NOT_FOUND", 'Deal room not found');
    }
    res.json({ dealRoom: room });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

// =====================
// INVESTOR DIRECTORY
// =====================

router.get('/investors', asyncHandler(async (req: Request, res: Response) => {
  try {
    const profiles = await db
      .select({
        profile: investorProfiles,
        org: {
          id: organizations.id,
          name: organizations.name,
        },
      })
      .from(investorProfiles)
      .leftJoin(organizations, eq(investorProfiles.organizationId, organizations.id))
      .orderBy(desc(investorProfiles.isVerified), desc(investorProfiles.dealsClosed));
    res.json({ investors: profiles });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.get('/investors/:id', asyncHandler(async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    const results = await db
      .select({
        profile: investorProfiles,
        org: {
          id: organizations.id,
          name: organizations.name,
        },
      })
      .from(investorProfiles)
      .leftJoin(organizations, eq(investorProfiles.organizationId, organizations.id))
      .where(eq(investorProfiles.id, id))
      .limit(1);

    if (results.length === 0) {
      return sendError(res, 404, "NOT_FOUND", 'Investor profile not found');
    }
    res.json({ investor: results[0] });
  } catch (error) {
    Errors.internal(res, error);
  }
}));

router.patch('/investors/me', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    // Only the customer-editable columns: the platform's verification and
    // reputation fields, and the row's id and tenant key, are not the body's.
    const data = investorProfileEdits(req.body);

    // Upsert: try update first, then insert if not found
    const existing = await db
      .select({ id: investorProfiles.id })
      .from(investorProfiles)
      .where(eq(investorProfiles.organizationId, org.id))
      .limit(1);

    if (existing.length > 0) {
      const [updated] = await db
        .update(investorProfiles)
        .set({ ...data, updatedAt: clock.now() })
        .where(eq(investorProfiles.organizationId, org.id))
        .returning();
      return res.json({ profile: updated, success: true });
    }

    // Create new profile
    const profile = await marketplaceService.getInvestorProfile(org.id);
    const [updated] = await db
      .update(investorProfiles)
      .set({ ...data, updatedAt: clock.now() })
      .where(eq(investorProfiles.organizationId, org.id))
      .returning();
    res.json({ profile: updated, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "investor profile");
  }
}));

// =====================
// PREMIUM UPGRADE
// =====================

router.post('/listings/:id/upgrade', asyncHandler(async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const result = await marketplaceService.upgradeToPremium(org.id, parseInt(routeParam(req.params.id)));
    res.json({ result, success: true });
  } catch (error) {
    answerMarketplaceFailure(res, error, "listing");
  }
}));

export default router;
