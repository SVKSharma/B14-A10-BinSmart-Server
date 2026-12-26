/**
 * Calendar-date helpers in Bangladesh time. The platform runs on Dhaka
 * business days: request numbers use the Dhaka year and pickup dates are
 * compared with "today" in Dhaka, never the server's local timezone.
 */
export const DHAKA_TIME_ZONE = "Asia/Dhaka";

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const dhakaDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: DHAKA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** `YYYY-MM-DD` for the given instant in Asia/Dhaka. */
export function dhakaDateString(at: Date = new Date()): string {
  const parts = dhakaDateFormatter.formatToParts(at);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

/** Calendar year in Asia/Dhaka for the given instant. */
export function dhakaYear(at: Date = new Date()): number {
  return Number(dhakaDateString(at).slice(0, 4));
}

/** True only for a real `YYYY-MM-DD` calendar date. */
export function isValidDateOnly(value: string): boolean {
  const match = DATE_ONLY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Whether a `YYYY-MM-DD` date falls on or after today's date in Dhaka. */
export function isDhakaDateTodayOrLater(
  value: string,
  now: Date = new Date(),
): boolean {
  return isValidDateOnly(value) && value >= dhakaDateString(now);
}

/** Whether a `YYYY-MM-DD` date falls on or before today's date in Dhaka. */
export function isDhakaDateTodayOrEarlier(
  value: string,
  now: Date = new Date(),
): boolean {
  return isValidDateOnly(value) && value <= dhakaDateString(now);
}

/**
 * Anchors a validated `YYYY-MM-DD` calendar date at 12:00 Asia/Dhaka so the
 * same calendar day renders in Dhaka and UTC. Used for date-only business
 * fields stored as `Date` (e.g. `collection.collectedAt`).
 */
export function dhakaDateAnchor(value: string): Date {
  if (!isValidDateOnly(value)) {
    throw new RangeError("Date must be a real YYYY-MM-DD calendar date.");
  }
  return new Date(`${value}T12:00:00+06:00`);
}
