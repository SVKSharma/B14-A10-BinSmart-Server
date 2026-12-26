import { Router, type NextFunction, type Request, type Response } from "express";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { AppError } from "../lib/errors.js";
import {
  findPaymentAttemptIdByTranId,
  processPaymentCallback,
  type PaymentCallbackOutcome,
} from "../services/payments.js";
import type {
  PaymentCallbackHint,
  PaymentProviderAdapter,
} from "../services/payment-provider.js";
import { createConfiguredPaymentProvider } from "../services/sslcommerz.js";

/**
 * Only these gateway fields are read from an untrusted browser/IPN request.
 * They are forwarded to the adapter for server-side verification and are
 * never trusted as proof of payment, never logged and never persisted raw.
 */
const CALLBACK_FIELDS = [
  "tran_id",
  "val_id",
  "status",
  "amount",
  "currency",
  "bank_tran_id",
  "card_type",
  "card_brand",
] as const;

const FIELD_VALUE_MAX = 256;

function firstString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") return item;
    }
  }
  return null;
}

function extractCallbackPayload(req: Request): Record<string, string> {
  const sources: unknown[] = [req.body, req.query];
  const payload: Record<string, string> = {};
  for (const field of CALLBACK_FIELDS) {
    for (const source of sources) {
      if (typeof source !== "object" || source === null) continue;
      const value = firstString(
        (source as Record<string, unknown>)[field],
      );
      if (value !== null) {
        payload[field] = value.slice(0, FIELD_VALUE_MAX);
        break;
      }
    }
  }
  return payload;
}

function resultPageUrl(paymentId: string | null): string {
  const base = `${env.clientUrl}/dashboard/payments/result`;
  if (!paymentId) return base;
  return `${base}?paymentId=${encodeURIComponent(paymentId)}`;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export interface PaymentCallbacksRouterOptions {
  paymentProvider?: PaymentProviderAdapter;
}

/**
 * Public SSLCommerz callback endpoints mounted at
 * `/api/payments/sslcommerz`. Browser returns (success/fail/cancel) never mark
 * anything paid from query or form fields: they verify server-to-server when
 * possible and always redirect to the client result page, which waits for the
 * authenticated, server-verified attempt status. The IPN endpoint verifies
 * and responds with a plain acknowledgement so the gateway can retry later.
 */
export function createPaymentCallbacksRouter(
  options: PaymentCallbacksRouterOptions = {},
): Router {
  const router = Router();
  const provider =
    options.paymentProvider ?? createConfiguredPaymentProvider();

  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    next();
  });

  async function handleReturn(
    req: Request,
    res: Response,
    hint: Extract<PaymentCallbackHint, "success" | "fail" | "cancel">,
  ): Promise<PaymentCallbackOutcome | null> {
    const payload = extractCallbackPayload(req);
    const tranId = payload.tran_id ?? "";
    let attemptId: string | null = null;
    let outcome: PaymentCallbackOutcome | null = null;

    if (tranId) {
      try {
        attemptId = await findPaymentAttemptIdByTranId(tranId);
        if (attemptId) {
          const result = await processPaymentCallback({
            tranId,
            payload,
            hint,
            provider,
          });
          outcome = result.outcome;
        }
      } catch (error) {
        logger.warn(
          {
            hint,
            provider: provider.id,
            hasAttempt: Boolean(attemptId),
            errName: errorName(error),
            code: error instanceof AppError ? error.code : undefined,
          },
          "Payment return could not be verified immediately; result page will show server status",
        );
      }
    }

    res.redirect(302, resultPageUrl(attemptId));
    return outcome;
  }

  for (const hint of ["success", "fail", "cancel"] as const) {
    router.all(`/${hint}`, async (req: Request, res: Response, next) => {
      try {
        await handleReturn(req, res, hint);
      } catch (error) {
        next(error);
      }
    });
  }

  router.post("/ipn", async (req: Request, res: Response, next) => {
    try {
      const payload = extractCallbackPayload(req);
      const tranId = payload.tran_id ?? "";
      if (!tranId) {
        res.status(200).type("text/plain").send("OK");
        return;
      }
      const attemptId = await findPaymentAttemptIdByTranId(tranId);
      if (!attemptId) {
        logger.warn(
          { provider: provider.id },
          "Ignoring payment IPN for an unknown transaction",
        );
        res.status(200).type("text/plain").send("OK");
        return;
      }

      try {
        const result = await processPaymentCallback({
          tranId,
          payload,
          hint: "ipn",
          provider,
        });
        logger.info(
          {
            provider: provider.id,
            paymentId: attemptId,
            outcome: result.outcome,
          },
          "Payment IPN processed",
        );
      } catch (error) {
        if (
          error instanceof AppError &&
          error.code === "PAYMENT_VERIFICATION_UNAVAILABLE"
        ) {
          logger.warn(
            { provider: provider.id, paymentId: attemptId },
            "Payment IPN verification unavailable; asking gateway to retry",
          );
          res.status(503).type("text/plain").send("RETRY");
          return;
        }
        throw error;
      }
      res.status(200).type("text/plain").send("OK");
    } catch (error) {
      next(error);
    }
  });

  return router;
}
