/**
 * What else happens when a deal is called off, said before it is. The server
 * does it in the same save (server/services/esign/endDealSigning.ts).
 */
export const WITHDRAWS_DOCUMENTS = "Any document still out for signature is withdrawn, so its signing links stop working.";
export const DELETE_ALSO = `${WITHDRAWS_DOCUMENTS} If the deal is closed, a commission nobody has been paid on it is removed too.`;
