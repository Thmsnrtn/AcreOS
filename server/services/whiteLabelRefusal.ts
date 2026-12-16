/**
 * The white-label service's refusals, kept in a db-free module so a route can
 * answer them by class, with fixed copy, rather than echo the thrown text.
 *
 *   config_exists  → 409: the named organization already has a configuration.
 *   config_missing → 404: the caller's organization has none to update.
 */
export type WhiteLabelRefusalCode = "config_exists" | "config_missing";

/** The 409's copy. The 404 uses the standard not-found copy. */
export const WHITE_LABEL_CONFIG_EXISTS_COPY =
  "That organization already has a white-label configuration.";

export class WhiteLabelRefusal extends Error {
  constructor(
    readonly code: WhiteLabelRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "WhiteLabelRefusal";
  }
}
