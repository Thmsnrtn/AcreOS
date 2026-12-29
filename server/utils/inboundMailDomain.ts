/** The domain whose mail reaches the app (routes-inbound-email.ts). Read on each call. */
export function inboundMailDomain(): string {
  return process.env.INBOUND_EMAIL_DOMAIN || "replies.acreos.io";
}
