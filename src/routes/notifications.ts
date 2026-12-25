import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth, type AuthContext } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  NOTIFICATIONS_DEFAULT_LIMIT,
  NOTIFICATIONS_MAX_LIMIT,
} from "../services/notifications.js";

const listQuerySchema = z.strictObject({
  page: z.coerce
    .number({ error: "Page must be a whole number." })
    .int("Page must be a whole number.")
    .min(1, "Page must be 1 or more.")
    .max(10_000, "Page is too large.")
    .default(1),
  limit: z.coerce
    .number({ error: "Limit must be a whole number." })
    .int("Limit must be a whole number.")
    .min(1, "Limit must be 1 or more.")
    .max(
      NOTIFICATIONS_MAX_LIMIT,
      `Limit cannot be more than ${NOTIFICATIONS_MAX_LIMIT}.`,
    )
    .default(NOTIFICATIONS_DEFAULT_LIMIT),
  unread: z
    .enum(["true", "false"], { error: "Unread must be true or false." })
    .optional(),
});

function getAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return req.auth;
}

/**
 * In-app notifications API. Every route is scoped to the signed-in user: the
 * recipient comes from the verified session, never from the query or body.
 */
export const notificationsRouter = Router();

notificationsRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

notificationsRouter.use(requireAuth());

notificationsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const query = listQuerySchema.parse(req.query);
    const result = await listNotifications({
      userId: auth.userId,
      page: query.page,
      limit: query.limit,
      unread: query.unread === "true",
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

notificationsRouter.get("/unread-count", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const unreadCount = await getUnreadNotificationCount(auth.userId);
    res.json({ data: { unreadCount } });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post("/read-all", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const result = await markAllNotificationsRead(auth.userId);
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post("/:id/read", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const notification = await markNotificationRead({
      userId: auth.userId,
      notificationId: typeof req.params.id === "string" ? req.params.id : "",
    });
    res.json({ data: notification });
  } catch (error) {
    next(error);
  }
});
