import { z } from "zod";

const LOG_LEVELS = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;

const NODE_ENVS = ["development", "test", "production"] as const;

const PAYMENT_PROVIDERS = ["sslcommerz"] as const;

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_FALLBACK_MODEL = "gemma-4-31b";
const GEMINI_MODEL_PATTERN = /^[A-Za-z0-9._-]+$/;

const MONGODB_SCHEME = /^mongodb(\+srv)?:\/\//;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const httpUrl = z
  .string()
  .trim()
  .refine(isHttpUrl, "Must be a valid http(s) URL")
  .transform((value) => value.replace(/\/+$/, ""));

const optionalNonEmpty = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).optional(),
);

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(NODE_ENVS).default("development"),
  PORT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .trim()
      .regex(/^\d+$/, "Must be a whole number")
      .transform((value) => Number(value))
      .pipe(z.number().int().min(1).max(65535))
      .optional(),
  ),
  CLIENT_URL: httpUrl,
  SERVER_PUBLIC_URL: httpUrl,
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  MONGODB_URI: optionalNonEmpty,
  MONGODB_URI_TEST: optionalNonEmpty,
  BETTER_AUTH_SECRET: z
    .string({ error: "Required" })
    .min(32, "Must be at least 32 characters"),
  BETTER_AUTH_URL: httpUrl,
  JWT_ISSUER: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    httpUrl.optional(),
  ),
  JWT_AUDIENCE: optionalNonEmpty,
  GOOGLE_CLIENT_ID: z.string().trim().min(1, "Required"),
  GOOGLE_CLIENT_SECRET: z.string().trim().min(1, "Required"),
  IMGBB_API_KEY: z.string({ error: "Required" }).trim().min(1, "Required"),
  GEMINI_API_KEY: optionalNonEmpty,
  GEMINI_MODEL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .trim()
      .regex(GEMINI_MODEL_PATTERN, "Must be a valid Gemini model name")
      .optional(),
  ),
  GEMINI_FALLBACK_MODEL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .trim()
      .regex(GEMINI_MODEL_PATTERN, "Must be a valid Gemini model name")
      .optional(),
  ),
  PAYMENT_PROVIDER: z
    .enum(PAYMENT_PROVIDERS, {
      error: "PAYMENT_PROVIDER must be sslcommerz.",
    })
    .default("sslcommerz"),
  PAYMENT_SANDBOX: z
    .preprocess(
      (value) =>
        typeof value === "string" ? value.trim().toLowerCase() : value,
      z
        .enum(["true"], {
          error: "PAYMENT_SANDBOX must be true; only sandbox payments are allowed.",
        })
        .default("true"),
    )
    .transform(() => true),
  SSLCOMMERZ_STORE_ID: optionalNonEmpty,
  SSLCOMMERZ_STORE_PASSWORD: optionalNonEmpty,
});

export interface Env {
  nodeEnv: (typeof NODE_ENVS)[number];
  port: number;
  clientUrl: string;
  serverPublicUrl: string;
  logLevel: (typeof LOG_LEVELS)[number];
  databaseUri: string;
  databaseName: string;
  betterAuthSecret: string;
  betterAuthUrl: string;
  /** JWT issuer; defaults to BETTER_AUTH_URL (the Better Auth public origin). */
  jwtIssuer: string;
  /** JWT audience expected on every verified access token. */
  jwtAudience: string;
  googleClientId: string;
  googleClientSecret: string;
  imgbbApiKey: string;
  geminiApiKey?: string;
  geminiModel: string;
  geminiFallbackModel: string;
  paymentProvider: (typeof PAYMENT_PROVIDERS)[number];
  paymentSandbox: boolean;
  sslcommerzStoreId?: string;
  sslcommerzStorePassword?: string;
}

/**
 * Reads the database name from a MongoDB connection string without exposing
 * credentials. Returns null when the URI has no scheme or no database path.
 */
export function extractDatabaseName(uri: string): string | null {
  if (!MONGODB_SCHEME.test(uri)) return null;
  const afterScheme = uri.replace(MONGODB_SCHEME, "");
  const at = afterScheme.lastIndexOf("@");
  const hostAndPath = at >= 0 ? afterScheme.slice(at + 1) : afterScheme;
  const slash = hostAndPath.indexOf("/");
  if (slash < 0) return null;
  const rest = hostAndPath.slice(slash + 1);
  const database = rest.split("?")[0]?.trim();
  if (!database) return null;
  try {
    return decodeURIComponent(database);
  } catch {
    return database;
  }
}

function formatIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(env)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/**
 * Validates and normalizes environment variables. Pure: does not read
 * process.env or load files. Never includes raw values in error messages.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = rawEnvSchema.superRefine((raw, ctx) => {
    try {
      const authUrl = new URL(raw.BETTER_AUTH_URL);
      if (authUrl.pathname !== "/" || authUrl.search || authUrl.hash) {
        ctx.addIssue({
          code: "custom",
          path: ["BETTER_AUTH_URL"],
          message: "Must be the app origin without a path, query or hash",
        });
      }
      if (authUrl.origin !== new URL(raw.CLIENT_URL).origin) {
        ctx.addIssue({
          code: "custom",
          path: ["BETTER_AUTH_URL"],
          message:
            "Must share the client origin so auth cookies and OAuth callbacks are first-party",
        });
      }
    } catch {
      // Invalid URLs are already reported by the field schemas.
    }

    if (raw.NODE_ENV === "production") {
      // Production cookies are Secure, OAuth callbacks and payment callbacks
      // are public URLs, and JWTs are verified against the configured issuer;
      // all of them must be served over TLS.
      const publicUrls = [
        ["CLIENT_URL", raw.CLIENT_URL],
        ["BETTER_AUTH_URL", raw.BETTER_AUTH_URL],
        ["SERVER_PUBLIC_URL", raw.SERVER_PUBLIC_URL],
        ["JWT_ISSUER", raw.JWT_ISSUER],
      ] as const;
      for (const [field, value] of publicUrls) {
        if (!value) continue;
        try {
          if (new URL(value).protocol !== "https:") {
            ctx.addIssue({
              code: "custom",
              path: [field],
              message: "Must use https in production",
            });
          }
        } catch {
          // Invalid URLs are already reported by the field schemas.
        }
      }
    }

    if (raw.NODE_ENV === "test") {
      if (!raw.MONGODB_URI_TEST) {
        ctx.addIssue({
          code: "custom",
          path: ["MONGODB_URI_TEST"],
          message: "Required when NODE_ENV=test",
        });
        return;
      }
      if (!MONGODB_SCHEME.test(raw.MONGODB_URI_TEST)) {
        ctx.addIssue({
          code: "custom",
          path: ["MONGODB_URI_TEST"],
          message: "Must start with mongodb:// or mongodb+srv://",
        });
        return;
      }
      const database = extractDatabaseName(raw.MONGODB_URI_TEST);
      if (!database || !database.endsWith("_test")) {
        ctx.addIssue({
          code: "custom",
          path: ["MONGODB_URI_TEST"],
          message: "Must include a database name ending in _test",
        });
      }
      return;
    }

    if (!raw.MONGODB_URI) {
      ctx.addIssue({
        code: "custom",
        path: ["MONGODB_URI"],
        message: "Required",
      });
      return;
    }
    if (!MONGODB_SCHEME.test(raw.MONGODB_URI)) {
      ctx.addIssue({
        code: "custom",
        path: ["MONGODB_URI"],
        message: "Must start with mongodb:// or mongodb+srv://",
      });
      return;
    }
    const database = extractDatabaseName(raw.MONGODB_URI);
    if (!database) {
      ctx.addIssue({
        code: "custom",
        path: ["MONGODB_URI"],
        message: "Must include a database name in the path",
      });
    } else if (database.endsWith("_test")) {
      ctx.addIssue({
        code: "custom",
        path: ["MONGODB_URI"],
        message: "Test databases are only allowed through MONGODB_URI_TEST",
      });
    }
  }).safeParse(source);

  if (!result.success) {
    throw new Error(`Invalid environment configuration — ${formatIssues(result.error.issues)}`);
  }

  const raw = result.data;
  const isTest = raw.NODE_ENV === "test";
  const databaseUri = isTest ? raw.MONGODB_URI_TEST : raw.MONGODB_URI;
  const databaseName = databaseUri ? extractDatabaseName(databaseUri) : null;

  if (!databaseUri || !databaseName) {
    // superRefine guarantees this; keep a defensive guard for the type checker.
    throw new Error("Invalid environment configuration — database URI is required");
  }

  return {
    nodeEnv: raw.NODE_ENV,
    port: raw.PORT ?? 4000,
    clientUrl: raw.CLIENT_URL,
    serverPublicUrl: raw.SERVER_PUBLIC_URL,
    logLevel: raw.LOG_LEVEL,
    databaseUri,
    databaseName,
    betterAuthSecret: raw.BETTER_AUTH_SECRET,
    betterAuthUrl: raw.BETTER_AUTH_URL,
    jwtIssuer: raw.JWT_ISSUER ?? raw.BETTER_AUTH_URL,
    jwtAudience: raw.JWT_AUDIENCE ?? "binsmart-api",
    googleClientId: raw.GOOGLE_CLIENT_ID,
    googleClientSecret: raw.GOOGLE_CLIENT_SECRET,
    imgbbApiKey: raw.IMGBB_API_KEY,
    geminiApiKey: raw.GEMINI_API_KEY,
    geminiModel: raw.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL,
    geminiFallbackModel:
      raw.GEMINI_FALLBACK_MODEL ?? DEFAULT_GEMINI_FALLBACK_MODEL,
    paymentProvider: raw.PAYMENT_PROVIDER,
    paymentSandbox: raw.PAYMENT_SANDBOX,
    sslcommerzStoreId: raw.SSLCOMMERZ_STORE_ID,
    sslcommerzStorePassword: raw.SSLCOMMERZ_STORE_PASSWORD,
  };
}
