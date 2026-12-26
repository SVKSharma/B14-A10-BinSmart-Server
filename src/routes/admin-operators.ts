import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthContext } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  activateAdminOperator,
  adminOperatorCreateSchema,
  adminOperatorListQuerySchema,
  adminOperatorUpdateSchema,
  createAdminOperator,
  deactivateAdminOperator,
  deleteAdminOperator,
  getAdminOperatorDetail,
  listAdminOperators,
  updateAdminOperator,
} from "../services/admin-operators.js";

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
 * Admin-only operator management. Every route requires an authenticated admin
 * session; responses are never cached. Operators are ordinary Better Auth
 * credential accounts (`role: "operator"`) created and maintained server-side.
 */
export const adminOperatorsRouter = Router();

adminOperatorsRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

adminOperatorsRouter.use(requireAuth(), requireRole("admin"));

adminOperatorsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = adminOperatorListQuerySchema.parse(req.query);
    const result = await listAdminOperators(query);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

adminOperatorsRouter.post("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = adminOperatorCreateSchema.parse(req.body);
    const created = await createAdminOperator({ actorId: auth.userId, data });
    res.status(201).json({ data: created });
  } catch (error) {
    next(error);
  }
});

adminOperatorsRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    const data = await getAdminOperatorDetail(getStringParam(req.params.id));
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

adminOperatorsRouter.patch("/:id", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = adminOperatorUpdateSchema.parse(req.body);
    const updated = await updateAdminOperator({
      actorId: auth.userId,
      operatorId: getStringParam(req.params.id),
      data,
    });
    res.json({ data: updated });
  } catch (error) {
    next(error);
  }
});

adminOperatorsRouter.delete("/:id", async (req: Request, res: Response, next) => {
  try {
    const result = await deleteAdminOperator(getStringParam(req.params.id));
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});

adminOperatorsRouter.post(
  "/:id/deactivate",
  async (req: Request, res: Response, next) => {
    try {
      const data = await deactivateAdminOperator(getStringParam(req.params.id));
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

adminOperatorsRouter.post(
  "/:id/activate",
  async (req: Request, res: Response, next) => {
    try {
      const data = await activateAdminOperator(getStringParam(req.params.id));
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
