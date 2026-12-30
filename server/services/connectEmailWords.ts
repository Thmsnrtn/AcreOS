/**
 * How a customer connects the email their own sellers, buyers and borrowers get.
 *
 * Every refusal for a missing email identity says this one sentence. They used
 * to be typed by hand and sent people to "Settings → Connections", a place that
 * does not exist, or told them to verify a domain, which no screen can do.
 */
import { PLACE_TEXT } from "./paxPlaces";

export const CONNECT_EMAIL_HOW = `Connect your email first: add your own Amazon SES account in ${PLACE_TEXT.byok}.`;
