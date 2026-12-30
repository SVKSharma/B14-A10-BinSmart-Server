import { randomUUID } from "node:crypto";
import express, { type Express, type RequestHandler } from "express";
import helmetModule, { type HelmetOptions } from "helmet";
import { pinoHttp } from "pino-http";
import { getAuthHandler } from "./config/auth.js";
import { connectDatabase } from "./config/database.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import {
  createApiRateLimiter,
  type ApiRateLimitOptions,
} from "./middleware/rate-limit.js";
import type { ImgbbUploadResult } from "./services/imgbb.js";
import { createAiRouter } from "./routes/ai.js";
import { adminCategoriesRouter } from "./routes/admin-categories.js";
import {
  adminAreasRouter,
  adminCentersRouter,
} from "./routes/admin-locations.js";
import { adminOperatorsRouter } from "./routes/admin-operators.js";
import { adminRequestsRouter } from "./routes/admin-requests.js";
import { customerPaymentsRouter } from "./routes/customer-payments.js";
import { createCustomerRequestsRouter } from "./routes/customer-requests.js";
import {
  adminDashboardRouter,
  customerDashboardRouter,
  operatorDashboardRouter,
} from "./routes/dashboards.js";
import { healthHandler, rootStatusHandler } from "./routes/health.js";
import { meRouter } from "./routes/me.js";
import { notificationsRouter } from "./routes/notifications.js";
import { operatorRecyclingRouter } from "./routes/operator-recycling.js";
import { operatorRequestsRouter } from "./routes/operator-requests.js";
import { createPaymentCallbacksRouter } from "./routes/payment-callbacks.js";
import { publicRouter } from "./routes/public.js";
import { createUploadsRouter } from "./routes/uploads.js";
import type { AiGenerator } from "./services/ai-assistant.js";
import type { PaymentProviderAdapter } from "./services/payment-provider.js";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Vercel's Node TypeScript checker resolves helmet's CommonJS declaration even
// for ESM imports, which types the default import as the module namespace
// instead of the callable middleware factory. At runtime Node executes the
// callable default export, so narrow the factory type explicitly.
const helmet = helmetModule as unknown as (
  options?: HelmetOptions,
) => RequestHandler;

export interface CreateAppOptions {
  rateLimit?: ApiRateLimitOptions;
  /** Injectable ImgBB upload call for tests; defaults to the real API client. */
  uploadImage?: (image: {
    buffer: Buffer;
    bytes: number;
    format: "jpg" | "png" | "webp";
    mime: string;
    width: number;
    height: number;
  }) => Promise<ImgbbUploadResult>;
  uploadRateLimit?: { windowMs?: number; limit?: number };
  /**
   * Injectable payment provider for tests; defaults to the real SSLCommerz
   * adapter configured from env. Callback and Pay Now routes share it.
   */
  paymentProvider?: PaymentProviderAdapter;
  /** Injectable Gemini text generator for tests; defaults to the real SDK. */
  aiGenerate?: AiGenerator;
  aiTimeoutMs?: number;
  aiRateLimit?: { windowMs?: number; limit?: number };
  /**
   * Connect MongoDB on each API request when needed. Used by the default
   * serverless (Vercel) export, which has no process-level startup hook.
   */
  connectDatabaseOnRequest?: boolean;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  app.disable("x-powered-by");
  // Render terminates TLS with one proxy in front of the service; local dev has none.
  app.set("trust proxy", env.nodeEnv === "production" ? 1 : false);

  app.use(
    pinoHttp({
      logger,
      genReqId(req, res) {
        const header = req.headers["x-request-id"];
        const id =
          typeof header === "string" && REQUEST_ID_PATTERN.test(header)
            ? header
            : randomUUID();
        res.setHeader("x-request-id", id);
        return id;
      },
      customLogLevel(_req, res, err) {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return "info";
      },
      autoLogging: {
        ignore: (req) => req.url === "/api/health",
      },
      serializers: {
        req(req) {
          return {
            id: req.id,
            method: req.method,
            url: req.url,
            remoteAddress: req.remoteAddress,
          };
        },
        res(res) {
          return { statusCode: res.statusCode };
        },
      },
    }),
  );

  app.use(helmet());

  if (options.connectDatabaseOnRequest) {
    // Serverless cold starts (Vercel) have no process-level bootstrap, so
    // lazily connect MongoDB before handling API requests (including health).
    app.use("/api", async (_req, _res, next) => {
      try {
        await connectDatabase();
        next();
      } catch (error) {
        next(error);
      }
    });
  }

  // Public status endpoints stay outside the API limiter so uptime monitors are not throttled.
  app.get("/", rootStatusHandler);
  app.get("/api/health", healthHandler);

  app.use("/api", createApiRateLimiter(options.rateLimit));

  // Better Auth reads the raw request stream, so it must run before the JSON
  // and form body parsers. The handler is resolved per request so app creation
  // does not depend on an already-open database connection.
  app.all("/api/auth/{*splat}", async (req, res, next) => {
    try {
      // Auth responses can carry session cookies or (at /api/auth/token) an
      // access JWT. Mark every auth response non-cacheable so no browser or
      // intermediary proxy stores credentials.
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      await getAuthHandler()(req, res);
    } catch (error) {
      next(error);
    }
  });

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false, limit: "100kb" }));

  app.use("/api/public", publicRouter);
  app.use("/api/me", meRouter);
  app.use("/api/notifications", notificationsRouter);
  app.use(
    "/api/customer/requests",
    createCustomerRequestsRouter({
      paymentProvider: options.paymentProvider,
    }),
  );
  app.use(
    "/api/ai",
    createAiRouter({
      generate: options.aiGenerate,
      timeoutMs: options.aiTimeoutMs,
      rateLimit: options.aiRateLimit,
    }),
  );
  app.use("/api/customer/dashboard", customerDashboardRouter);
  app.use("/api/customer/payments", customerPaymentsRouter);
  app.use(
    "/api/payments/sslcommerz",
    createPaymentCallbacksRouter({
      paymentProvider: options.paymentProvider,
    }),
  );
  app.use("/api/operator", operatorRecyclingRouter);
  app.use("/api/operator/requests", operatorRequestsRouter);
  app.use("/api/operator/dashboard", operatorDashboardRouter);
  app.use("/api/admin/categories", adminCategoriesRouter);
  app.use("/api/admin/operators", adminOperatorsRouter);
  app.use("/api/admin/requests", adminRequestsRouter);
  app.use("/api/admin/dashboard", adminDashboardRouter);
  app.use("/api/admin/areas", adminAreasRouter);
  app.use("/api/admin/recycling-centers", adminCentersRouter);

  app.use(
    "/api/uploads",
    createUploadsRouter({
      upload: options.uploadImage,
      rateLimit: options.uploadRateLimit,
    }),
  );

  // Feature routers are mounted under /api from later sections.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

// Vercel's zero-config Express entrypoint loads src/app.ts and requires a
// default export. Local development uses src/server.ts, which boots the
// process and connects MongoDB explicitly before listening.
export default createApp({ connectDatabaseOnRequest: true });
