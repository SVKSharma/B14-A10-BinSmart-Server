/**
 * Server-side request pricing. All weights are integer grams and all prices
 * are integer poisha per kilogram. Each line is rounded half-up to the
 * nearest poisha and only then summed (never round the unrounded total).
 */
export const REQUEST_MIN_GRAMS = 1;
export const REQUEST_MAX_GRAMS = 10_000_000;
export const GRAMS_PER_KG = 1000;

function assertIntegerInRange(
  value: number,
  min: number,
  max: number,
  label: string,
): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(
      `${label} must be an integer between ${min} and ${max}.`,
    );
  }
}

/**
 * Fee for one request line: round-half-up(grams × unitPricePoishaPerKg / 1000).
 * Example: 3 g at 500 poisha/kg → 1.5 → 2 poisha.
 */
export function calculateLineFeePoisha(
  estimatedGrams: number,
  unitPricePoishaPerKg: number,
): number {
  assertIntegerInRange(
    estimatedGrams,
    REQUEST_MIN_GRAMS,
    REQUEST_MAX_GRAMS,
    "Estimated grams",
  );
  assertIntegerInRange(
    unitPricePoishaPerKg,
    1,
    10_000_000,
    "Unit price per kg",
  );
  const numerator = estimatedGrams * unitPricePoishaPerKg;
  if (!Number.isSafeInteger(numerator)) {
    throw new RangeError("Fee calculation overflowed safe integer precision.");
  }
  // Positive integers only: floor((numerator + 500) / 1000) is round-half-up.
  return Math.floor((numerator + 500) / GRAMS_PER_KG);
}

/** Sum of per-line half-up rounded fees. */
export function calculateEstimatedFeePoisha(
  items: readonly {
    estimatedGrams: number;
    unitPricePoishaPerKg: number;
  }[],
): number {
  let total = 0;
  for (const item of items) {
    total += calculateLineFeePoisha(
      item.estimatedGrams,
      item.unitPricePoishaPerKg,
    );
    if (!Number.isSafeInteger(total)) {
      throw new RangeError("Fee total overflowed safe integer precision.");
    }
  }
  return total;
}

/**
 * Final collection fee: sum of per-line half-up rounded fees using each
 * item's actual collected grams and the unit price saved at request creation.
 * Prices and totals are never accepted from clients.
 */
export function calculateFinalFeePoisha(
  items: readonly {
    actualGrams: number;
    unitPricePoishaPerKg: number;
  }[],
): number {
  let total = 0;
  for (const item of items) {
    total += calculateLineFeePoisha(
      item.actualGrams,
      item.unitPricePoishaPerKg,
    );
    if (!Number.isSafeInteger(total)) {
      throw new RangeError("Fee total overflowed safe integer precision.");
    }
  }
  return total;
}
