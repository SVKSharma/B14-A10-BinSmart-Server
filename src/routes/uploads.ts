import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { createUploadRateLimiter } from "../middleware/rate-limit.js";
import { parseImageUpload } from "../middleware/upload.js";
import { AppError } from "../lib/errors.js";
import { UPLOAD_PURPOSES } from "../models/upload.js";
import {
  uploadPurposeImage,
  type UploadImageDeps,
} from "../services/uploads.js";

const purposeSchema = z.enum(UPLOAD_PURPOSES);

const uploadBodySchema = z.strictObject({
  purpose: purposeSchema,
});

export interface UploadsRouterOptions extends UploadImageDeps {
  rateLimit?: { windowMs?: number; limit?: number };
}

export function createUploadsRouter(options: UploadsRouterOptions = {}) {
  const router = Router();
  const uploadRateLimiter = createUploadRateLimiter(options.rateLimit);

  router.use((_req: Request, res: Response, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.post(
    "/",
    requireAuth(),
    uploadRateLimiter,
    parseImageUpload,
    async (req: Request, res: Response, next) => {
      try {
        const { purpose } = uploadBodySchema.parse(req.body ?? {});

        if (!req.file) {
          throw new AppError(422, "VALIDATION_ERROR", "Choose an image to upload.", [
            { path: "image", message: "Choose an image to upload." },
          ]);
        }

        const authContext = req.auth;
        if (!authContext) {
          throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
        }

        const data = await uploadPurposeImage({
          actor: {
            userId: authContext.userId,
            role: authContext.user.role,
            onboardingComplete: authContext.user.onboardingComplete,
          },
          purpose,
          buffer: req.file.buffer,
          deps: options.upload ? { upload: options.upload } : undefined,
        });

        res.status(201).json({ data });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
