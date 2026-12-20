import { Router, type Request, type Response } from 'express';
import { Errors } from './utils/errors';

/**
 * Buyer network — a FROZEN marketplace satellite (ladder-gated behind
 * `feature_marketplace`; frozenSurfaceGates.test.ts, marketplaceLadderIsClosed.test.ts).
 *
 * Founder ruling 2026-12-20 (#1043 7888612269, item 7): CURE IN PLACE before
 * any unfreeze is considered. Every handler here used to be a stub: the two
 * POSTs answered 201 `{ success: true }` with an id made from the clock and
 * saved nothing, and the reads answered empty lists and zero analytics that a
 * caller could not tell from a real, empty network. Deletion was not chosen.
 *
 * There is no buyer-network store behind these routes — no table, no matcher,
 * no alert dispatcher — so each one now refuses with 501 NOT_IMPLEMENTED and
 * names what is missing. A real save replaces a refusal only when the store it
 * writes to exists. tests/unit/buyerNetworkRefusesUntilBuilt.test.ts pins
 * every registered route, so a new stub added here fails until it refuses too.
 */
const router = Router();

const NO_STORE = 'There is no buyer-network store yet';

function refuse(what: string) {
  return (_req: Request, res: Response) => {
    Errors.notImplemented(res, `${what} is not built: ${NO_STORE}, so nothing can be read or saved here.`);
  };
}

// Demand heatmap per state.
router.get('/buyer-network/demand/:state', refuse('Buyer demand by state'));

// Buyer profiles.
router.get('/buyer-network/buyers', refuse('The buyer list'));
router.get('/buyer-network/buyers/:id', refuse('Buyer profiles'));
router.post('/buyer-network/buyers', refuse('Saving a buyer profile'));

// Matching buyers to a property.
router.get('/buyer-network/matches/:propertyId', refuse('Buyer matching'));

// Network-wide analytics.
router.get('/buyer-network/analytics', refuse('Buyer-network analytics'));

// Buyer alerts for new listings.
router.post('/buyer-network/alerts', refuse('Buyer alerts'));

// Geographic demand heatmap (GeoJSON).
router.get('/buyer-network/heatmap', refuse('The buyer demand heatmap'));

export default router;
