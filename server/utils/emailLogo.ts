/**
 * The logo at the top of the email this product sends as itself.
 *
 * Mail clients do not draw SVG, so it is a PNG on a white ground, written by
 * scripts/generate-icons.mjs from client/public/images/brand-logo.svg.
 * A reader with images turned off sees the alt text, styled as the name.
 *
 * Never use it in mail sent as a customer: that mail carries the customer's
 * own identity.
 */
import { appOrigin } from "./appOrigin";

export function emailLogoHtml(): string {
  return `<img src="${appOrigin()}/images/brand-logo-email.png" width="160" height="32" alt="RangeMeridian" style="display:block;border:0;font-weight:700;font-size:16px;color:#123B32;">`;
}
