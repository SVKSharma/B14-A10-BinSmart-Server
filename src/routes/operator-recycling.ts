import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthContext } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  completeOperatorRequest,
  getOperatorRecyclingDetail,
  listOperatorRecycling,
  listOperatorRecyclingCenters,
  operatorRecyclingItemSchema,
  operatorRecyclingListQuerySchema,
  operatorRequestCompleteSchema,
  saveOperatorItemRecycling,
} from "../services/operator-recycling.js";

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
 * Operator recycling workspace: own paid/completed requests, per-item
 * recyclable/non-recyclable recording and final completion. Operator-only,
 * assignment-scoped and never cached.
 */
export const operatorRecyclingRouter = Router();

operatorRecyclingRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

operatorRecyclingRouter.use(requireAuth(), requireRole("operator"));

operatorRecyclingRouter.get("/recycling", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const query = operatorRecyclingListQuerySchema.parse(req.query);
    const result = await listOperatorRecycling(auth.userId, query);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

operatorRecyclingRouter.get(
  "/recycling-centers",
  async (_req: Request, res: Response, next) => {
    try {
      const data = await listOperatorRecyclingCenters();
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

operatorRecyclingRouter.get(
  "/requests/:id/recycling",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = await getOperatorRecyclingDetail(
        auth.userId,
        getStringParam(req.params.id),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

operatorRecyclingRouter.put(
  "/requests/:id/items/:itemId/recycling",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const payload = operatorRecyclingItemSchema.parse(req.body);
      const data = await saveOperatorItemRecycling({
        operator: auth.user,
        requestId: getStringParam(req.params.id),
        itemId: getStringParam(req.params.itemId),
        data: payload,
      });
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

operatorRecyclingRouter.post(
  "/requests/:id/complete",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      operatorRequestCompleteSchema.parse(req.body ?? {});
      const data = await completeOperatorRequest({
        operator: auth.user,
        requestId: getStringParam(req.params.id),
      });
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
