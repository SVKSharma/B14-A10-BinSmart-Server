import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthContext } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  adminRequestAssignSchema,
  adminRequestCancelSchema,
  adminRequestListQuerySchema,
  adminRequestRejectSchema,
  approveAdminRequest,
  cancelAdminRequest,
  getAdminRequestDetail,
  listAdminRequests,
  reassignAdminRequest,
  rejectAdminRequest,
} from "../services/admin-requests.js";

function getAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return req.auth;
}

function getStringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Admin-only collection request review and lifecycle actions. Every route
 * requires an authenticated admin session and responses are never cached.
 * Request state, assignment and fee math are enforced by the service using
 * conditional single-document updates.
 */
export const adminRequestsRouter = Router();

adminRequestsRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

adminRequestsRouter.use(requireAuth(), requireRole("admin"));

adminRequestsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = adminRequestListQuerySchema.parse(req.query);
    const result = await listAdminRequests(query);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

adminRequestsRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    const data = await getAdminRequestDetail(getStringParam(req.params.id));
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

adminRequestsRouter.post(
  "/:id/approve",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = adminRequestAssignSchema.parse(req.body);
      const updated = await approveAdminRequest({
        actorId: auth.userId,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

adminRequestsRouter.post(
  "/:id/reassign",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = adminRequestAssignSchema.parse(req.body);
      const updated = await reassignAdminRequest({
        actorId: auth.userId,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

adminRequestsRouter.post(
  "/:id/reject",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = adminRequestRejectSchema.parse(req.body);
      const updated = await rejectAdminRequest({
        actorId: auth.userId,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

adminRequestsRouter.post(
  "/:id/cancel",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = adminRequestCancelSchema.parse(req.body);
      const updated = await cancelAdminRequest({
        actorId: auth.userId,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);
