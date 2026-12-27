import { Router, type NextFunction, type Request, type Response } from "express";
import { requireAuth, requireCompleteCustomer } from "../middleware/auth.js";
import { createAiRateLimiter } from "../middleware/rate-limit.js";
import {
  answerAiChat,
  parseAiChatRequest,
  type AiGenerator,
} from "../services/ai-assistant.js";

export interface AiRouterOptions {
  generate?: AiGenerator;
  timeoutMs?: number;
  rateLimit?: { windowMs?: number; limit?: number };
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * Customer-only recycling assistant at `POST /api/ai/chat` (Section 28).
 * Requires a signed-in customer with a complete profile; per-user rate
 * limited; non-streaming JSON response with friendly provider error mapping.
 * No chat history is persisted and no business records are sent to Gemini.
 */
export function createAiRouter(options: AiRouterOptions = {}) {
  const router = Router();
  const aiRateLimiter = createAiRateLimiter(options.rateLimit);

  router.use(noStore);

  router.post(
    "/chat",
    requireAuth(),
    requireCompleteCustomer,
    aiRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = parseAiChatRequest(req.body ?? {});
        const data = await answerAiChat({
          message: input.message,
          history: input.history,
          generate: options.generate,
          timeoutMs: options.timeoutMs,
        });
        res.json({ data });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
