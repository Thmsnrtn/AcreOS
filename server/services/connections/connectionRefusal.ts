/**
 * The platform-connection writers' refusals, kept in a module with no
 * database or crypto imports so the founder routes can answer them by class.
 *
 *   unknown_provider — the provider is not in the catalog
 *   unknown_field    — the field is not one the provider declares
 *   empty_value      — a blank value (disconnect is how a field is cleared)
 *
 * The routes used to answer every throw from these writers as a 400 carrying
 * its text, so a database or encryption fault reached the founder as a 400
 * in the driver's words.
 */
export type ConnectionRefusalCode = "unknown_provider" | "unknown_field" | "empty_value";

export class ConnectionRefusal extends Error {
  constructor(
    readonly code: ConnectionRefusalCode,
    message: string,
    /** The field refused, when the refusal is about one. */
    readonly field?: string,
  ) {
    super(message);
    this.name = "ConnectionRefusal";
  }
}

/** What the founder is told, per code. Fixed copy: never the thrown text. */
export const CONNECTION_REFUSAL_COPY: Readonly<Record<ConnectionRefusalCode, string>> = {
  unknown_provider: "That provider isn't in the connections catalog.",
  unknown_field: "That provider doesn't take this field. Nothing was saved.",
  empty_value: "A value can't be blank. Nothing was saved. To clear a connection, disconnect it.",
};
