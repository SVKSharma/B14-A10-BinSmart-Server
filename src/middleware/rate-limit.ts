import { ipKeyGenerator, rateLimit } from "express-rate-limit";

export interface ApiRateLimitOptions {
  windowMs?: number;
  limit?: number;
}

export function createApiRateLimiter(options: ApiRateLimitOptions = {}) {
  return rateLimit({
    windowMs: options.windowMs ?? 60_000,
    limit: options.limit ?? 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests. Please try again later.",
        },
      });
    },
  });
}

/**
 * Tighter limiter for the image upload endpoint: 20 uploads per signed-in
 * user per 10 minutes. Mount after `requireAuth` so the key is the verified
 * user id; falls back to the client IP only if no auth context is present.
 */
export function createUploadRateLimiter(
  options: { windowMs?: number; limit?: number } = {},
) {
  return rateLimit({
    windowMs: options.windowMs ?? 10 * 60_000,
    limit: options.limit ?? 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => {
      const userId = req.auth?.userId;
      return userId ? `user:${userId}` : ipKeyGenerator(req.ip ?? "unknown");
    },
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many image uploads. Please wait a few minutes and try again.",
        },
      });
    },
  });
}

/**
 * Per-user AI assistant limiter: 20 chat turns per signed-in customer per
 * 10 minutes. Mount after auth guards so the key is the verified user id.
 */
export function createAiRateLimiter(
  options: { windowMs?: number; limit?: number } = {},
) {
  return rateLimit({
    windowMs: options.windowMs ?? 10 * 60_000,
    limit: options.limit ?? 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => {
      const userId = req.auth?.userId;
      return userId ? `user:${userId}` : ipKeyGenerator(req.ip ?? "unknown");
    },
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message:
            "You have reached the AI assistant limit. Please wait a few minutes and try again.",
        },
      });
    },
  });
}
