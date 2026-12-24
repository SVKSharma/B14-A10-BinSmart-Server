import { describe, expect, it } from "vitest";
import {
  NAME_MAX_LENGTH,
  PHONE_INVALID_MESSAGE,
  nameSchema,
  normalizeName,
  normalizePhone,
  passwordPolicyError,
  phoneSchema,
} from "../../src/lib/auth-policy.js";

describe("normalizePhone", () => {
  it("accepts local and international Bangladeshi mobile formats", () => {
    expect(normalizePhone("01712345678")).toBe("01712345678");
    expect(normalizePhone(" 01712-345678 ")).toBe("01712345678");
    expect(normalizePhone("+880 1712 345678")).toBe("01712345678");
    expect(normalizePhone("8801912345678")).toBe("01912345678");
    expect(normalizePhone("(+880) 1812-345678")).toBe("01812345678");
  });

  it("rejects invalid or non-Bangladeshi numbers", () => {
    expect(normalizePhone("01212345678")).toBeNull();
    expect(normalizePhone("0171234567")).toBeNull();
    expect(normalizePhone("017123456789")).toBeNull();
    expect(normalizePhone("+14155550123")).toBeNull();
    expect(normalizePhone("not-a-phone")).toBeNull();
    expect(normalizePhone(1712345678)).toBeNull();
    expect(normalizePhone(null)).toBeNull();
  });
});

describe("passwordPolicyError", () => {
  it("accepts a password with letters and numbers within bounds", () => {
    expect(passwordPolicyError("Secret123")).toBeNull();
    expect(passwordPolicyError("পাসওয়ার্ড1")).toBeNull();
    expect(passwordPolicyError("a1" + "x".repeat(126))).toBeNull();
  });

  it("rejects missing, short, long and single-class passwords", () => {
    expect(passwordPolicyError(undefined)).toMatch(/required/i);
    expect(passwordPolicyError("")).toMatch(/required/i);
    expect(passwordPolicyError("Abc1234")).toMatch(/at least 8/);
    expect(passwordPolicyError("a1" + "x".repeat(127))).toMatch(/128 characters or fewer/);
    expect(passwordPolicyError("abcdefgh")).toMatch(/letter and one number/);
    expect(passwordPolicyError("12345678")).toMatch(/letter and one number/);
    expect(passwordPolicyError("!@#$%^&*")).toMatch(/letter and one number/);
  });
});

describe("normalizeName and schemas", () => {
  it("trims and collapses whitespace and rejects empty or oversized names", () => {
    expect(normalizeName("  Rahim   Uddin ")).toBe("Rahim Uddin");
    expect(normalizeName("   ")).toBeNull();
    expect(normalizeName("x".repeat(NAME_MAX_LENGTH + 1))).toBeNull();
    expect(normalizeName(42)).toBeNull();
  });

  it("normalizes phones through the shared Zod schema", () => {
    expect(phoneSchema.parse("+880 1712-345678")).toBe("01712345678");
    expect(() => phoneSchema.parse("12345")).toThrow(PHONE_INVALID_MESSAGE);
    expect(() => phoneSchema.parse("   ")).toThrow();
  });

  it("normalizes names through the shared Zod schema", () => {
    expect(nameSchema.parse("  A   B ")).toBe("A B");
    expect(() => nameSchema.parse("   ")).toThrow(/required/i);
    expect(() => nameSchema.parse("x".repeat(NAME_MAX_LENGTH + 1))).toThrow();
  });
});
