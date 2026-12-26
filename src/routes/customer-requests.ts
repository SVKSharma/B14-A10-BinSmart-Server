import { Router, type Request, type Response } from "express";
import {
  requireAuth,
  requireCompleteCustomer,
  type AuthContext,
} from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  cancelCustomerRequest,
  createCustomerRequest,
  customerRequestCancelSchema,
  customerRequestCreateSchema,
  customerRequestListQuerySchema,
  getCustomerRequest,
  listCustomerRequests,
} from "../services/customer-requests.js";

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
 * Customer-owned collection requests. Every route requires a signed-in
 * customer with a complete profile; staff roles get 403 and customer
 * ownership is enforced by scoping every query to `req.auth.userId`.
 * Responses are never cached.
 */
export const customerRequestsRouter = Router();

customerRequestsRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

customerRequestsRouter.use(requireAuth(), requireCompleteCustomer);

customerRequestsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const query = customerRequestListQuerySchema.parse(req.query);
    const result = await listCustomerRequests({
      customerId: auth.userId,
      query,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

customerRequestsRouter.post("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = customerRequestCreateSchema.parse(req.body ?? {});
    const created = await createCustomerRequest({
      customer: auth.user,
      data,
    });
    res.status(201).json({ data: created });
  } catch (error) {
    next(error);
  }
});

customerRequestsRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = await getCustomerRequest({
      customerId: auth.userId,
      requestId: getStringParam(req.params.id),
    });
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

customerRequestsRouter.post(
  "/:id/cancel",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = customerRequestCancelSchema.parse(req.body ?? {});
      const updated = await cancelCustomerRequest({
        customer: auth.user,
        requestId: getStringParam(req.params.id),
        data,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);
