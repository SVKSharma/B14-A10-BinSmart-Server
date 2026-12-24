import { z } from "zod";

export const USER_ROLES = ["customer", "operator", "admin"] as const;

export type UserRole = (typeof USER_ROLES)[number];

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const NAME_MAX_LENGTH = 100;

export const PHONE_REQUIRED_MESSAGE = "Phone number is required.";
export const PHONE_INVALID_MESSAGE =
  "Enter a valid Bangladeshi mobile number (e.g. 01712345678).";

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === "string" && (USER_ROLES as readonly string[]).includes(value);
}

/**
 * Validates and normalizes a Bangladeshi mobile number to local 11-digit form.
 * Accepts spaces, dashes and parentheses and the +880 / 880 prefixes.
 * Returns null for anything else. Phone is contact data, never a login key.
 */
export function normalizePhone(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const compact = input.trim().replace(/[\s\-().]/g, "");
  if (/^01[3-9]\d{8}$/.test(compact)) return compact;
  if (/^(?:\+?880)1[3-9]\d{8}$/.test(compact)) return `0${compact.slice(-10)}`;
  return null;
}

/**
 * Returns a user-facing policy error for a candidate password, or null when
 * valid. Length bounds mirror Better Auth's email/password configuration;
 * the extra rule requires at least one letter and one digit.
 */
export function passwordPolicyError(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0) {
    return "Password is required.";
  }
  if (input.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`;
  }
  if (input.length > PASSWORD_MAX_LENGTH) {
    return `Password must be ${PASSWORD_MAX_LENGTH} characters or fewer.`;
  }
  if (!/\p{L}/u.test(input) || !/\d/.test(input)) {
    return "Password must include at least one letter and one number.";
  }
  return null;
}

/**
 * Trims and collapses whitespace in a display name. Returns null when the
 * name is missing, empty or longer than the allowed bound.
 */
export function normalizeName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const normalized = input.trim().replace(/\s+/g, " ");
  if (normalized.length === 0 || normalized.length > NAME_MAX_LENGTH) return null;
  return normalized;
}

/** Shared Zod schema for user-entered phone numbers. */
export const phoneSchema = z
  .string()
  .trim()
  .min(1, PHONE_REQUIRED_MESSAGE)
  .transform((value, ctx) => {
    const normalized = normalizePhone(value);
    if (!normalized) {
      ctx.addIssue({ code: "custom", message: PHONE_INVALID_MESSAGE });
      return z.NEVER;
    }
    return normalized;
  });

/** Shared Zod schema for display names. */
export const nameSchema = z
  .string()
  .trim()
  .min(1, "Full name is required.")
  .max(NAME_MAX_LENGTH, `Full name must be ${NAME_MAX_LENGTH} characters or fewer.`)
  .transform((value, ctx) => {
    const normalized = normalizeName(value);
    if (!normalized) {
      ctx.addIssue({ code: "custom", message: "Full name is required." });
      return z.NEVER;
    }
    return normalized;
  });
