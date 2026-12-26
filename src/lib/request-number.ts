export const REQUEST_NUMBER_PREFIX = "BS";
export const REQUEST_NUMBER_SEQUENCE_MIN_DIGITS = 6;

/** Counter document `_id` for a Dhaka calendar year, e.g. `request:2026`. */
export function requestCounterKey(year: number): string {
  return `request:${year}`;
}

/**
 * Human-facing request number: `BS-YYYY-000001`. The zero padding is a
 * minimum of six digits; sequences past 999999 keep growing instead of
 * overlapping.
 */
export function formatRequestNumber(year: number, sequence: number): string {
  if (!Number.isSafeInteger(year) || year < 2000 || year > 9999) {
    throw new RangeError("Request year must be a four-digit calendar year.");
  }
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new RangeError("Request sequence must be a positive integer.");
  }
  const padded = String(sequence).padStart(
    REQUEST_NUMBER_SEQUENCE_MIN_DIGITS,
    "0",
  );
  return `${REQUEST_NUMBER_PREFIX}-${year}-${padded}`;
}
