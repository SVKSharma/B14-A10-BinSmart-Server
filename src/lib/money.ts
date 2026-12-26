/**
 * Server-side money helpers. Amounts are integer poisha; display uses two
 * decimals with grouped thousands. Gateway amounts are decimal BDT strings
 * with at most two fractional digits and are parsed without floating point.
 */
export function formatPoishaLabel(poisha: number): string {
  if (!Number.isSafeInteger(poisha) || poisha < 0) {
    throw new RangeError("Amount must be a non-negative integer of poisha.");
  }
  const formatted = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(poisha / 100);
  return `৳ ${formatted}`;
}

/** Plain decimal BDT string suitable for the payment gateway (e.g. "1250.00"). */
export function formatPoishaAmount(poisha: number): string {
  if (!Number.isSafeInteger(poisha) || poisha < 0) {
    throw new RangeError("Amount must be a non-negative integer of poisha.");
  }
  const whole = Math.floor(poisha / 100);
  const fraction = String(poisha % 100).padStart(2, "0");
  return `${whole}.${fraction}`;
}

const BDT_AMOUNT_PATTERN = /^(\d{1,12})(?:\.(\d{1,2}))?$/;

/**
 * Parses a decimal BDT amount (string or JSON number from a gateway response)
 * into integer poisha. Rejects negatives, commas, currency symbols, more than
 * two decimals, non-finite values and unsafe totals. Returns null on invalid
 * input so callers can flag amount mismatches instead of throwing.
 */
export function parseBdtAmountToPoisha(value: unknown): number | null {
  let text: string;
  if (typeof value === "string") {
    text = value.trim();
  } else if (typeof value === "number" && Number.isFinite(value)) {
    text = value.toFixed(2);
  } else {
    return null;
  }
  const match = BDT_AMOUNT_PATTERN.exec(text);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(2, "0"));
  const poisha = whole * 100 + fraction;
  if (!Number.isSafeInteger(poisha) || poisha < 0) return null;
  return poisha;
}
