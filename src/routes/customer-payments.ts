import { Router, type Request, type Response } from "express";
import {
  requireAuth,
  requireCompleteCustomer,
  type AuthContext,
} from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  customerPaymentListQuerySchema,
  getCustomerPayment,
  listCustomerPayments,
} from "../services/payments.js";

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
 * Customer payment history. Every query is scoped to the signed-in customer;
 * malformed, unknown and foreign payment ids all return 404. Responses never
 * include checkout URLs, provider sessions, raw gateway payloads or card data.
 */
export const customerPaymentsRouter = Router();

customerPaymentsRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

customerPaymentsRouter.use(requireAuth(), requireCompleteCustomer);

customerPaymentsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const query = customerPaymentListQuerySchema.parse(req.query);
    const result = await listCustomerPayments({
      customerId: auth.userId,
      query,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

customerPaymentsRouter.get(
  "/:id",
  async (req: Request, res: Response, next) => {
    try {
      const auth = getAuthContext(req);
      const data = await getCustomerPayment({
        customerId: auth.userId,
        paymentId: getStringParam(req.params.id),
      });
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
