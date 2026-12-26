import { describe, expect, it } from "vitest";
import {
  dhakaDateString,
  dhakaYear,
  isDhakaDateTodayOrLater,
  isValidDateOnly,
} from "../../src/lib/dhaka-date.js";
import {
  calculateEstimatedFeePoisha,
  calculateLineFeePoisha,
  REQUEST_MAX_GRAMS,
  REQUEST_MIN_GRAMS,
} from "../../src/lib/request-pricing.js";
import {
  formatRequestNumber,
  requestCounterKey,
} from "../../src/lib/request-number.js";

describe("request pricing", () => {
  it("calculates exact whole and fractional line fees with integer poisha", () => {
    expect(calculateLineFeePoisha(1000, 2500)).toBe(2500);
    expect(calculateLineFeePoisha(1500, 2500)).toBe(3750);
    expect(calculateLineFeePoisha(2500, 1200)).toBe(3000);
    expect(calculateLineFeePoisha(REQUEST_MAX_GRAMS, 10_000_000)).toBe(
      100_000_000_000,
    );
  });

  it("rounds each line half-up to the nearest poisha", () => {
    // 2.5 → 3, 2.499 → 2
    expect(calculateLineFeePoisha(1, 2500)).toBe(3);
    expect(calculateLineFeePoisha(1, 2499)).toBe(2);
    // 1.5 → 2
    expect(calculateLineFeePoisha(3, 500)).toBe(2);
    expect(calculateLineFeePoisha(1, 1500)).toBe(2);
    // 0.5 → 1
    expect(calculateLineFeePoisha(5, 100)).toBe(1);
    expect(calculateLineFeePoisha(1, 500)).toBe(1);
    // exact integer and below-half values
    expect(calculateLineFeePoisha(1, 1000)).toBe(1);
    expect(calculateLineFeePoisha(1, 400)).toBe(0);
    expect(calculateLineFeePoisha(REQUEST_MIN_GRAMS, 1)).toBe(0);
  });

  it("sums per-line rounded fees instead of rounding the unrounded total", () => {
    // Unrounded lines: 0.5 + 0.8 = 1.3 (would round to 1); line-rounded: 1 + 1.
    expect(
      calculateEstimatedFeePoisha([
        { estimatedGrams: 1, unitPricePoishaPerKg: 500 },
        { estimatedGrams: 1, unitPricePoishaPerKg: 800 },
      ]),
    ).toBe(2);
    expect(
      calculateEstimatedFeePoisha([
        { estimatedGrams: 1, unitPricePoishaPerKg: 500 },
        { estimatedGrams: 1, unitPricePoishaPerKg: 800 },
        { estimatedGrams: 1500, unitPricePoishaPerKg: 2500 },
        { estimatedGrams: 2500, unitPricePoishaPerKg: 1200 },
      ]),
    ).toBe(6752);
    expect(calculateEstimatedFeePoisha([])).toBe(0);
  });

  it("rejects invalid weights and prices with RangeError", () => {
    const invalidInputs: Array<[number, number]> = [
      [0, 2500],
      [-1, 2500],
      [1.5, 2500],
      [REQUEST_MAX_GRAMS + 1, 2500],
      [1000, 0],
      [1000, -10],
      [1000, 12.5],
      [1000, 10_000_001],
      [Number.NaN, 2500],
      [1000, Number.POSITIVE_INFINITY],
    ];
    for (const [grams, price] of invalidInputs) {
      expect(() => calculateLineFeePoisha(grams, price)).toThrow(RangeError);
    }
    expect(() =>
      calculateEstimatedFeePoisha([
        { estimatedGrams: 1000, unitPricePoishaPerKg: 2500 },
        { estimatedGrams: 0, unitPricePoishaPerKg: 2500 },
      ]),
    ).toThrow(RangeError);
  });
});

describe("request numbers", () => {
  it("formats BS-YYYY-000001 and keeps growing past six digits", () => {
    expect(formatRequestNumber(2026, 1)).toBe("BS-2026-000001");
    expect(formatRequestNumber(2026, 42)).toBe("BS-2026-000042");
    expect(formatRequestNumber(2026, 999_999)).toBe("BS-2026-999999");
    expect(formatRequestNumber(2026, 1_000_000)).toBe("BS-2026-1000000");
    expect(requestCounterKey(2026)).toBe("request:2026");
  });

  it("rejects invalid years and sequences", () => {
    const invalidInputs: Array<[number, number]> = [
      [99, 1],
      [1999, 1],
      [2026, 0],
      [2026, -3],
      [2026, 1.5],
      [2026.5, 1],
    ];
    for (const [year, sequence] of invalidInputs) {
      expect(() => formatRequestNumber(year, sequence)).toThrow(RangeError);
    }
  });
});

describe("Dhaka dates", () => {
  it("uses Asia/Dhaka calendar days regardless of UTC midnight", () => {
    // 17:59:59 UTC is 23:59:59 in Dhaka (UTC+6).
    expect(dhakaDateString(new Date("2026-12-25T17:59:59.000Z"))).toBe(
      "2026-12-25",
    );
    // 18:00 UTC is 00:00 the next day in Dhaka.
    expect(dhakaDateString(new Date("2026-12-25T18:00:00.000Z"))).toBe(
      "2026-12-26",
    );
    expect(dhakaYear(new Date("2026-12-31T18:30:00.000Z"))).toBe(2027);
    expect(dhakaYear(new Date("2026-12-31T17:30:00.000Z"))).toBe(2026);
  });

  it("accepts only real YYYY-MM-DD calendar dates", () => {
    expect(isValidDateOnly("2028-02-29")).toBe(true);
    expect(isValidDateOnly("2027-02-29")).toBe(false);
    expect(isValidDateOnly("2026-13-01")).toBe(false);
    expect(isValidDateOnly("2026-04-31")).toBe(false);
    expect(isValidDateOnly("2026-00-10")).toBe(false);
    expect(isValidDateOnly("2026-1-01")).toBe(false);
    expect(isValidDateOnly("2026-12-26T00:00:00Z")).toBe(false);
    expect(isValidDateOnly("not-a-date")).toBe(false);
  });

  it("compares pickup dates with today in Dhaka", () => {
    const now = new Date("2026-12-25T18:30:00.000Z"); // 2026-12-26 in Dhaka
    expect(isDhakaDateTodayOrLater("2026-12-25", now)).toBe(false);
    expect(isDhakaDateTodayOrLater("2026-12-26", now)).toBe(true);
    expect(isDhakaDateTodayOrLater("2026-12-27", now)).toBe(true);
    expect(isDhakaDateTodayOrLater("2027-01-01", now)).toBe(true);
    expect(isDhakaDateTodayOrLater("2026-02-30", now)).toBe(false);
  });
});
