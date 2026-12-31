/**
 * One way to print an engine figure in the unit it carries.
 *
 * Engines hand out integer cents, percentage points, fractions and counts, each
 * with its `unit`. Printing the bare number showed a $142,339.12 payoff as
 * "14233912". A headline metric is rounded (whole dollars, one decimal); an
 * assumption is printed exactly as it was used, because that is the figure the
 * numbers above it rest on.
 */

/** "$142,339.12" when there are cents to show, "$142,339" when there are none. */
function dollars(cents: number, exact: boolean): string {
  const abs = Math.abs(cents) / 100;
  const digits = exact && Math.round(Math.abs(cents)) % 100 !== 0 ? 2 : 0;
  const shown = digits > 0 ? abs : Math.round(abs);
  const text = shown.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${cents < 0 ? "−" : ""}$${text}`;
}

/** Up to two decimals, none of them a trailing zero. */
function plain(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/**
 * A unit may carry what it is measured against ("cents per booked night",
 * "percent of 365 nights"): the first word says how to print the number and
 * the rest follows it.
 */
function formatFigure(value: number, unit: string | undefined, exact: boolean): string {
  const [kind, ...rest] = (unit ?? "").split(" ");
  const against = rest.length > 0 ? ` ${rest.join(" ")}` : "";
  switch (kind) {
    case "cents":
      return dollars(value, exact) + against;
    case "ratio":
      return `${exact ? plain(value * 100) : (value * 100).toFixed(1)}%${against}`;
    case "percent":
      return `${exact ? plain(value) : value.toFixed(1)}%${against}`;
    case "multiple":
      return `${value.toFixed(2)}×${against}`;
    case "months":
      return `${plain(value)} mo${against}`;
    case "days":
      return `${plain(value)} ${value === 1 ? "day" : "days"}${against}`;
    case "":
      return plain(value);
    default:
      return `${plain(value)} ${unit}`;
  }
}

/** A headline metric. Null is "—", never zero. */
export function formatMetric(m: { value: number | null; unit: string }): string {
  return m.value === null ? "—" : formatFigure(m.value, m.unit, false);
}

/** An assumption behind the numbers. Words are already words and pass through. */
export function formatAssumption(a: { value: string | number | boolean; unit?: string }): string {
  if (typeof a.value === "number") return formatFigure(a.value, a.unit, true);
  if (typeof a.value === "boolean") return a.value ? "Yes" : "No";
  return a.value;
}

/** Cents an engine writes into a sentence, printed exactly. */
export function exactDollars(cents: number): string {
  return dollars(cents, true);
}
