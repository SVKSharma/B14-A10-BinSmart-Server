import { Router, type NextFunction, type Request, type Response } from "express";
import {
  requireAuth,
  requireCompleteCustomer,
  requireRole,
  type AuthContext,
} from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  getAdminDashboard,
  getCustomerDashboard,
  getOperatorDashboard,
} from "../services/analytics.js";

function getAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return req.auth;
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * Customer dashboard overview at `/api/customer/dashboard`.
 * Own records only; never cached.
 */
export const customerDashboardRouter = Router();

customerDashboardRouter.use(noStore, requireAuth(), requireCompleteCustomer);

customerDashboardRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = await getCustomerDashboard(auth.userId);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

/**
 * Operator dashboard overview at `/api/operator/dashboard`.
 * Current assignments only; never cached.
 */
export const operatorDashboardRouter = Router();

operatorDashboardRouter.use(noStore, requireAuth(), requireRole("operator"));

operatorDashboardRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = await getOperatorDashboard(auth.userId);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

/**
 * Admin dashboard overview at `/api/admin/dashboard`.
 * Platform-wide aggregates; never cached.
 */
export const adminDashboardRouter = Router();

adminDashboardRouter.use(noStore, requireAuth(), requireRole("admin"));

adminDashboardRouter.get("/", async (_req: Request, res: Response, next) => {
  try {
    const data = await getAdminDashboard();
    res.json({ data });
  } catch (error) {
    next(error);
  }
});
