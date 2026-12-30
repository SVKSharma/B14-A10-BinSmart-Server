import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { fromNodeHeaders } from "better-auth/node";
import type { AuthContext } from "../middleware/auth.js";
import { requireAuth } from "../middleware/auth.js";
import { getAuth } from "../config/auth.js";
import { getDatabase } from "../config/database.js";
import { AppError } from "../lib/errors.js";
import {
  nameSchema,
  passwordPolicyError,
  phoneSchema,
} from "../lib/auth-policy.js";
import {
  accountHasPassword,
  findAuthUserById,
  resolveUserRole,
  toMeResponse,
  updateAuthProfile,
} from "../services/auth-users.js";
import { updateSelfProfile } from "../services/profile.js";

const objectIdSchema = z
  .string({ error: "Invalid image identifier." })
  .regex(/^[0-9a-f]{24}$/i, "Invalid image identifier.");

const completeProfileSchema = z.strictObject({
  phone: phoneSchema,
  name: nameSchema.optional(),
});

const updateMeSchema = z.strictObject({
  name: nameSchema.optional(),
  phone: phoneSchema.optional(),
  /** Owned `profile` upload id to attach, or null to clear the photo. */
  imageUploadId: z.union([objectIdSchema, z.null()]).optional(),
});

const changePasswordSchema = z.strictObject({
  currentPassword: z
    .string({ error: "Current password is required." })
    .min(1, "Current password is required.")
    .max(128, "Current password is too long."),
  newPassword: z.string({ error: "New password is required." }).superRefine((value, ctx) => {
    const message = passwordPolicyError(value);
    if (message) ctx.addIssue({ code: "custom", message });
  }),
});

function getAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return req.auth;
}

async function loadMe(userId: string) {
  const updated = await findAuthUserById(getDatabase(), userId);
  if (!updated) throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  const role = resolveUserRole(updated);
  if (!role) throw new AppError(403, "FORBIDDEN", "This account has an invalid role.");
  const hasPassword = await accountHasPassword(getDatabase(), userId);
  return toMeResponse(updated, role, hasPassword);
}

export const meRouter = Router();

meRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

meRouter.get(
  "/",
  requireAuth({ allowPasswordChangeRequired: true }),
  (req: Request, res: Response) => {
    res.json({ data: getAuthContext(req).user });
  },
);

meRouter.patch(
  "/",
  requireAuth(),
  async (req: Request, res: Response, next) => {
    try {
      const body = updateMeSchema.parse(req.body ?? {});
      if (
        body.name === undefined &&
        body.phone === undefined &&
        body.imageUploadId === undefined
      ) {
        throw new AppError(
          422,
          "VALIDATION_ERROR",
          "Send at least one profile field to update.",
        );
      }
      const authContext = getAuthContext(req);
      const updated = await updateSelfProfile(
        getDatabase(),
        authContext.userId,
        body,
      );
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

meRouter.post(
  "/complete-profile",
  requireAuth(),
  async (req: Request, res: Response, next) => {
    try {
      const body = completeProfileSchema.parse(req.body);
      const authContext = getAuthContext(req);

      const updated = await updateAuthProfile(getDatabase(), authContext.userId, {
        phone: body.phone,
        ...(body.name !== undefined ? { name: body.name } : {}),
      });
      if (!updated) throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
      const role = resolveUserRole(updated);
      if (!role) throw new AppError(403, "FORBIDDEN", "This account has an invalid role.");
      const hasPassword = await accountHasPassword(
        getDatabase(),
        authContext.userId,
      );

      res.json({ data: toMeResponse(updated, role, hasPassword) });
    } catch (error) {
      next(error);
    }
  },
);

meRouter.post(
  "/change-password",
  requireAuth({ allowPasswordChangeRequired: true }),
  async (req: Request, res: Response, next) => {
    try {
      const body = changePasswordSchema.parse(req.body);
      const authContext = getAuthContext(req);

      if (!(await accountHasPassword(getDatabase(), authContext.userId))) {
        throw new AppError(
          400,
          "PASSWORD_NOT_SET",
          "This account signs in with Google, so there's no Bin Smart password to change.",
        );
      }

      // Better Auth's credential update authenticates with the session cookie
      // forwarded by the same-origin browser. Require that session to belong
      // to the Bearer-verified user so a mismatched cookie can never change
      // another account's password.
      const cookieSession = await getAuth().api.getSession({
        headers: fromNodeHeaders(req.headers),
      });
      if (!cookieSession?.user?.id || cookieSession.user.id !== authContext.userId) {
        throw new AppError(
          401,
          "UNAUTHENTICATED",
          "Your session has expired. Please sign in again.",
        );
      }

      const result = await getAuth().api.changePassword({
        headers: fromNodeHeaders(req.headers),
        body: {
          currentPassword: body.currentPassword,
          newPassword: body.newPassword,
          revokeOtherSessions: true,
        },
        returnHeaders: true,
      });

      for (const cookie of result.headers.getSetCookie()) {
        res.append("Set-Cookie", cookie);
      }

      const me = await loadMe(authContext.userId);
      res.json({ data: me });
    } catch (error) {
      next(error);
    }
  },
);
