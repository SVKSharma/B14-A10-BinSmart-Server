import type { PickupTimeSlot } from "../models/collection-request.js";

export const PICKUP_TIME_SLOT_LABELS: Record<PickupTimeSlot, string> = {
  MORNING: "Morning (08:00–12:00)",
  AFTERNOON: "Afternoon (12:00–16:00)",
  EVENING: "Evening (16:00–20:00)",
};

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Human label for a confirmed pickup schedule, e.g.
 * "28 Dec 2026, Morning (08:00–12:00)". Used in timeline entries and
 * customer notifications so every surface describes the slot the same way.
 */
export function formatPickupScheduleLabel(
  date: string,
  slot: PickupTimeSlot,
): string {
  const slotLabel = PICKUP_TIME_SLOT_LABELS[slot] ?? slot;
  const match = DATE_ONLY_PATTERN.exec(date);
  if (!match) return `${date}, ${slotLabel}`;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(calendar);
  return `${formatted}, ${slotLabel}`;
}
