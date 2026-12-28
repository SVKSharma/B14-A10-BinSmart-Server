import { APIError, betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Db } from "mongodb";
import { toNodeHandler } from "better-auth/node";
import { env } from "./env.js";
import { getDatabase } from "./database.js";
import {
  PHONE_INVALID_MESSAGE,
  PHONE_REQUIRED_MESSAGE,
  isUserRole,
  normalizeName,
  normalizePhone,
  passwordPolicyError,
  phoneSchema,
} from "../lib/auth-policy.js";
import { findAuthUserById } from "../services/auth-users.js";

function badRequest(code: string, message: string): APIError {
  return APIError.from("BAD_REQUEST", { code, message });
}

const SIGNUP_ROLES = ["customer", "operator"] as const;
type SignupRole = (typeof SIGNUP_ROLES)[number];

/**
 * Maps the public signup selector to a safe role. Only customer and operator
 * self-registration are allowed; admin accounts are provisioned manually in
 * MongoDB Atlas. Missing accountType keeps older clients and OAuth signups on
 * the customer default.
 */
function signupRoleFromAccountType(value: unknown): SignupRole {
  if (value === undefined || value === null) return "customer";
  if (
    typeof value === "string" &&
    (SIGNUP_ROLES as readonly string[]).includes(value)
  ) {
    return value as SignupRole;
  }
  throw badRequest(
    "INVALID_ACCOUNT_TYPE",
    "Choose either a customer or operator account.",
  );
}

/**
 * Validates fields Better Auth's email/password schema doesn't cover:
 * full name, required Bangladeshi phone on public signup, and password
 * letter+digit composition on signup and password change.
 */
const signupAndPasswordPolicy = (db: Db): BetterAuthPlugin => ({
  id: "binsmart-password-policy",
  hooks: {
    before: [
      {
        matcher: (context) => context.path === "/sign-up/email",
        handler: createAuthMiddleware(async (ctx) => {
          const body = (ctx.body ?? {}) as Record<string, unknown>;

          const name = normalizeName(body.name);
          if (!name) throw badRequest("INVALID_NAME", "Full name is required.");

          if (typeof body.phone !== "string" || body.phone.trim() === "") {
            throw badRequest("PHONE_REQUIRED", PHONE_REQUIRED_MESSAGE);
          }
          if (!normalizePhone(body.phone)) {
            throw badRequest("INVALID_PHONE", PHONE_INVALID_MESSAGE);
          }

          const passwordError = passwordPolicyError(body.password);
          if (passwordError) throw badRequest("INVALID_PASSWORD", passwordError);
        }),
      },
      {
        matcher: (context) => context.path === "/change-password",
        handler: createAuthMiddleware(async (ctx) => {
          const body = (ctx.body ?? {}) as Record<string, unknown>;
          const passwordError = passwordPolicyError(body.newPassword);
          if (passwordError) throw badRequest("INVALID_PASSWORD", passwordError);
        }),
      },
    ],
    after: [
      {
        // Clear the forced-change flag whenever Better Auth changes a password,
        // whether through our wrapper or the direct auth endpoint.
        matcher: (context) => context.path === "/change-password",
        handler: createAuthMiddleware(async (ctx) => {
          // After hooks still run when the endpoint threw; only a successful
          // password change may clear the forced-change flag.
          if (isAPIError(ctx.context.returned)) return;
          const userId = ctx.context.session?.user.id ?? ctx.context.newSession?.user.id;
          if (!userId) return;
          await ctx.context.internalAdapter.updateUser(userId, {
            mustChangePassword: false,
          });
        }),
      },
      {
        // Never mint an access JWT for a disabled account, even if a stale
        // session row still exists (deactivation also revokes sessions).
        matcher: (context) => context.path === "/token",
        handler: createAuthMiddleware(async (ctx) => {
          const userId = ctx.context.session?.user.id;
          if (!userId) return;
          const dbUser = await findAuthUserById(db, userId);
          if (!dbUser?.disabledAt) return;
          throw APIError.from("FORBIDDEN", {
            code: "ACCOUNT_DISABLED",
            message: "This account has been disabled.",
          });
        }),
      },
    ],
  },
});

export function createAuth(db: Db) {
  return betterAuth({
    appName: "Bin Smart",
    baseURL: env.betterAuthUrl,
    basePath: "/api/auth",
    secret: env.betterAuthSecret,
    trustedOrigins: [env.clientUrl],
    database: mongodbAdapter(db),
    plugins: [
      signupAndPasswordPolicy(db),
      jwt({
        jwks: {
          keyPairConfig: { alg: "EdDSA" },
          // Rotate weekly; old keys stay in the JWKS grace period so tokens
          // signed just before rotation still verify.
          rotationInterval: 60 * 60 * 24 * 7,
        },
        jwt: {
          issuer: env.jwtIssuer,
          audience: env.jwtAudience,
          expirationTime: "15m",
          // Never copy profile/role fields into the token: only the subject
          // (user id) and the session id used for revocation checks.
          definePayload: ({ session }) => ({ sid: session.id }),
        },
        // Tokens are only minted by the cookie-authenticated /api/auth/token
        // exchange, which also rejects disabled accounts. Do not attach a
        // token to /get-session responses.
        disableSettingJwtHeader: true,
      }),
    ],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      requireEmailVerification: false,
      autoSignIn: true,
    },
    socialProviders: {
      google: {
        clientId: env.googleClientId,
        clientSecret: env.googleClientSecret,
      },
    },
    account: {
      // Never auto-link a Google identity to an existing account by email.
      // Users must sign in with their original method instead.
      accountLinking: {
        enabled: false,
        disableImplicitLinking: true,
      },
    },
    user: {
      additionalFields: {
        phone: {
          type: "string",
          required: false,
          input: true,
          returned: true,
          validator: { input: phoneSchema },
        },
        accountType: {
          type: "string",
          required: false,
          input: true,
          returned: false,
        },
        role: {
          type: "string",
          required: false,
          defaultValue: "customer",
          input: false,
          returned: true,
        },
        disabledAt: {
          type: "date",
          required: false,
          input: false,
          returned: false,
        },
        mustChangePassword: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
          returned: true,
        },
      },
      validateUserInfo: async ({ user, source }) => {
        const role = user.role;
        if (role !== undefined && !isUserRole(role)) {
          return {
            error: "INVALID_ROLE",
            errorDescription: "Account role is not valid.",
          };
        }

        if (source.method === "oauth") {
          // Google never supplies a phone; customers add it on onboarding.
          if (user.phone !== undefined && user.phone !== null) {
            return {
              error: "OAUTH_PHONE_NOT_ALLOWED",
              errorDescription: "Phone numbers must be added after Google sign-in.",
            };
          }
          if (role !== undefined && role !== "customer") {
            return {
              error: "INVALID_ROLE",
              errorDescription: "Social sign-up only creates customer accounts.",
            };
          }
          return;
        }

        if (!normalizePhone(user.phone)) {
          return {
            error: "PHONE_REQUIRED",
            errorDescription: PHONE_REQUIRED_MESSAGE,
          };
        }
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const name =
              normalizeName(user.name) ??
              (typeof user.name === "string" ? user.name.trim() : "");
            const role = signupRoleFromAccountType(
              (user as { accountType?: unknown }).accountType,
            );
            return {
              data: {
                ...user,
                name,
                role,
              },
            };
          },
        },
        update: {
          before: async (user) => {
            if ("accountType" in user) {
              throw badRequest(
                "FIELD_NOT_ALLOWED",
                "Account type cannot be changed after sign-up.",
              );
            }
            const data = { ...user };
            if (typeof data.name === "string") {
              const normalized = normalizeName(data.name);
              if (!normalized) {
                throw badRequest("INVALID_NAME", "Full name is required.");
              }
              data.name = normalized;
            }
            if (typeof data.phone === "string") {
              const normalized = normalizePhone(data.phone);
              if (!normalized) {
                throw badRequest("INVALID_PHONE", PHONE_INVALID_MESSAGE);
              }
              data.phone = normalized;
            }
            return { data };
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const dbUser = await findAuthUserById(db, String(session.userId));
            if (!dbUser) {
              throw APIError.from("UNAUTHORIZED", {
                code: "USER_NOT_FOUND",
                message: "This account no longer exists.",
              });
            }
            if (dbUser.disabledAt) {
              throw APIError.from("FORBIDDEN", {
                code: "ACCOUNT_DISABLED",
                message: "This account has been disabled.",
              });
            }
          },
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
    },
    advanced: {
      cookiePrefix: "binsmart",
      useSecureCookies: env.nodeEnv === "production",
      // Better Auth skips origin checks when NODE_ENV=test by default; keep
      // CSRF/origin validation active in every environment.
      disableOriginCheck: false,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      },
    },
    onAPIError: {
      errorURL: `${env.clientUrl}/login`,
    },
    telemetry: { enabled: false },
    logger: {
      disabled: env.nodeEnv === "test",
      level: "warn",
    },
  });
}

export type AuthInstance = ReturnType<typeof createAuth>;

interface AuthRuntime {
  db: Db;
  auth: AuthInstance;
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

let runtime: AuthRuntime | null = null;

/**
 * Lazily builds Better Auth for the current database connection. This keeps
 * app creation independent of connection timing (for example health tests
 * that intentionally disconnect the database).
 */
function getRuntime(): AuthRuntime {
  const db = getDatabase();
  if (!runtime || runtime.db !== db) {
    const auth = createAuth(db);
    runtime = {
      db,
      auth,
      handler: toNodeHandler(auth),
    };
  }
  return runtime;
}

export function getAuth(): AuthInstance {
  return getRuntime().auth;
}

export function getAuthHandler(): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return getRuntime().handler;
}

export function resetAuthRuntime(): void {
  runtime = null;
}
