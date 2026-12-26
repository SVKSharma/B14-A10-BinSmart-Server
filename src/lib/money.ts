/**
 * Server-side money label for timeline messages and notifications. Amounts
 * are integer poisha; display uses two decimals with grouped thousands.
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
