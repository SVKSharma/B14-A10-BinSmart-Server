import { rateLimit } from "express-rate-limit";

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
