import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthContext } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  confirmOperatorFinalFee,
  getOperatorRequestDetail,
  listOperatorRequests,
  operatorRequestCollectionSchema,
  operatorRequestConfirmFeeSchema,
  operatorRequestListQuerySchema,
  operatorRequestScheduleSchema,
  recordOperatorCollection,
  scheduleOperatorRequest,
} from "../services/operator-requests.js";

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
 * Operator-only assigned request workspace. Every route requires a signed-in
 * operator whose temporary password has been changed, is scoped to requests
 * assigned to that operator, and is never cached.
 */
export const operatorRequestsRouter = Router();

operatorRequestsRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

operatorRequestsRouter.use(requireAuth(), requireRole("operator"));

operatorRequestsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const query = operatorRequestListQuerySchema.parse(req.query);
    const result = await listOperatorRequests(auth.userId, query);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

operatorRequestsRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = await getOperatorRequestDetail(
      auth.userId,
      getStringParam(req.params.id),
    );
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

operatorRequestsRouter.post(
  "/:id/schedule",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = operatorRequestScheduleSchema.parse(req.body);
      const updated = await scheduleOperatorRequest({
        operator: auth.user,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

operatorRequestsRouter.post(
  "/:id/collection",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = operatorRequestCollectionSchema.parse(req.body);
      const updated = await recordOperatorCollection({
        operator: auth.user,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

operatorRequestsRouter.post(
  "/:id/confirm-fee",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      operatorRequestConfirmFeeSchema.parse(req.body ?? {});
      const updated = await confirmOperatorFinalFee({
        operator: auth.user,
        requestId: getStringParam(req.params.id),
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);
