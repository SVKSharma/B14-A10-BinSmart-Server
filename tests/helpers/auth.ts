import request from "supertest";
import type { Express } from "express";

/**
 * Exchanges the Better Auth session cookie set by sign-up/sign-in for a
 * short-lived access JWT via `GET /api/auth/token` (Section 30). Returns the
 * value to send as the `Authorization` header (`Bearer <token>`).
 */
export async function bearerFromSessionCookie(
  app: Express,
  cookie: string,
): Promise<string> {
  const res = await request(app).get("/api/auth/token").set("Cookie", cookie);
  const token =
    res.body && typeof res.body === "object"
      ? (res.body as { token?: unknown }).token
      : undefined;
  if (res.status !== 200 || typeof token !== "string" || token.length === 0) {
    throw new Error(`JWT token exchange failed with status ${res.status}`);
  }
  return `Bearer ${token}`;
}
