import type { NextFunction, Request, Response } from "express";
import { getDatabase } from "../config/database.js";
import { verifyAccessToken } from "../config/jwt.js";
import { AppError } from "../lib/errors.js";
import {
  accountHasPassword,
  findAuthUserById,
  hasActiveSession,
  isOnboardingComplete,
  resolveUserRole,
  toMeResponse,
  type MeResponse,
} from "../services/auth-users.js";
import type { UserRole } from "../lib/auth-policy.js";

export interface AuthContext {
  userId: string;
  user: MeResponse;
}

export interface RequireAuthOptions {
  /** Let forced-password-change operators reach /api/me and change-password. */
  allowPasswordChangeRequired?: boolean;
}

function unauthenticated(): AppError {
  return new AppError(401, "UNAUTHENTICATED", "Authentication required.");
}

function forbidden(message = "You do not have permission to access this resource."): AppError {
  return new AppError(403, "FORBIDDEN", message);
}

/**
 * Reads the access token from an `Authorization: Bearer <token>` header.
 * Session cookies are never accepted on business endpoints.
 */
export function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

async function resolveAuthContext(req: Request): Promise<AuthContext> {
  const token = parseBearerToken(req.headers.authorization);
  if (!token) throw unauthenticated();

  let db;
  try {
    db = getDatabase();
  } catch {
    throw new AppError(503, "SERVICE_UNAVAILABLE", "Database is not available.");
  }

  let verified;
  try {
    verified = await verifyAccessToken(token);
  } catch {
    throw unauthenticated();
  }

  const dbUser = await findAuthUserById(db, verified.userId);
  if (!dbUser) throw unauthenticated();

  const [sessionActive, hasPassword] = await Promise.all([
    hasActiveSession(db, verified.sessionId, verified.userId),
    accountHasPassword(db, verified.userId),
  ]);
  if (!sessionActive) throw unauthenticated();

  const role = resolveUserRole(dbUser);
  if (!role) throw forbidden("This account has an invalid role.");

  if (dbUser.disabledAt) {
    throw new AppError(403, "ACCOUNT_DISABLED", "This account has been disabled.");
  }

  return {
    userId: dbUser._id.toString(),
    user: toMeResponse(dbUser, role, hasPassword),
  };
}

/**
 * Express authentication and account-status guard. The database role and
 * status are read on every request; session/JWT claims never grant access.
 */
export function requireAuth(options: RequireAuthOptions = {}) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const authContext = await resolveAuthContext(req);

      if (
        authContext.user.mustChangePassword &&
        !options.allowPasswordChangeRequired
      ) {
        throw new AppError(
          403,
          "PASSWORD_CHANGE_REQUIRED",
          "Change your temporary password before continuing.",
        );
      }

      req.auth = authContext;
      next();
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 401) {
        _res.setHeader("WWW-Authenticate", 'Bearer realm="binsmart"');
      }
      next(error);
    }
  };
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) return next(unauthenticated());
    if (!roles.includes(req.auth.user.role)) return next(forbidden());
    next();
  };
}

/**
 * Customer business guard: requires a complete customer profile (valid
 * phone onboarding). Staff roles use requireRole instead.
 */
export function requireCompleteCustomer(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (!req.auth) return next(unauthenticated());
  if (req.auth.user.role !== "customer") return next(forbidden());
  if (!req.auth.user.onboardingComplete) {
    return next(
      new AppError(
        403,
        "PROFILE_INCOMPLETE",
        "Complete your phone number to continue.",
      ),
    );
  }
  next();
}

export { isOnboardingComplete };
