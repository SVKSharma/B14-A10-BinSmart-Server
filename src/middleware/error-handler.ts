import type { NextFunction, Request, Response } from "express";
import { isAPIError } from "better-auth/api";
import { ZodError } from "zod";
import { AppError, type ErrorField } from "../lib/errors.js";
import { logger as rootLogger } from "../config/logger.js";

interface ErrorBody {
  error: {
    code: string;
    message: string;
    fields?: ErrorField[];
  };
}

function zodFields(error: ZodError): ErrorField[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => String(segment)).join("."),
    message: issue.message,
  }));
}

function errorResponse(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  fields?: ErrorField[],
): void {
  const error: ErrorBody["error"] = { code, message };
  if (fields && fields.length > 0) error.fields = fields;
  res.status(statusCode).json({ error } satisfies ErrorBody);
}

interface BodyParserError extends Error {
  type?: string;
  status?: number;
  statusCode?: number;
}

function isBodyParserError(error: unknown): error is BodyParserError {
  return error instanceof Error && typeof (error as BodyParserError).type === "string";
}

export function notFoundHandler(req: Request, res: Response): void {
  errorResponse(res, 404, "NOT_FOUND", `Route ${req.method} ${req.path} not found`);
}

export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  const log = req.log ?? rootLogger;

  if (error instanceof AppError) {
    if (error.statusCode >= 500) {
      log.error({ err: error }, "Request failed with application error");
    }
    errorResponse(res, error.statusCode, error.code, error.message, error.fields);
    return;
  }

  if (error instanceof ZodError) {
    errorResponse(res, 422, "VALIDATION_ERROR", "Validation failed", zodFields(error));
    return;
  }

  if (isAPIError(error)) {
    const status = error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status >= 500) {
      log.error({ err: error }, "Better Auth server call failed");
      errorResponse(res, 500, "INTERNAL_ERROR", "Internal server error");
      return;
    }
    const rawCode = typeof error.body?.code === "string" ? error.body.code : "";
    const code = /^[A-Z0-9_]{2,64}$/.test(rawCode)
      ? rawCode
      : status === 401
        ? "UNAUTHENTICATED"
        : status === 403
          ? "FORBIDDEN"
          : status === 404
            ? "NOT_FOUND"
            : "BAD_REQUEST";
    const rawMessage = error.body?.message ?? error.message;
    const message =
      typeof rawMessage === "string" && rawMessage.trim().length > 0
        ? rawMessage
        : "The request could not be processed";
    errorResponse(res, status, code, message);
    return;
  }

  if (isBodyParserError(error)) {
    if (error.type === "entity.parse.failed") {
      errorResponse(res, 400, "INVALID_JSON", "Request body is not valid JSON");
      return;
    }
    if (error.type === "entity.too.large") {
      errorResponse(res, 413, "PAYLOAD_TOO_LARGE", "Request body is too large");
      return;
    }
  }

  const named = error instanceof Error ? error : undefined;

  if (named?.name === "ValidationError") {
    const fields = Object.values(
      (error as { errors?: Record<string, { path?: string; message?: string }> }).errors ?? {},
    ).map((issue) => ({ path: issue.path ?? "", message: issue.message ?? "Invalid value" }));
    errorResponse(res, 422, "VALIDATION_ERROR", "Validation failed", fields);
    return;
  }

  if (named?.name === "CastError") {
    errorResponse(res, 400, "BAD_REQUEST", "Invalid identifier or value");
    return;
  }

  if (named && "code" in named && (named as { code?: unknown }).code === 11000) {
    errorResponse(res, 409, "CONFLICT", "A record with the same unique value already exists");
    return;
  }

  const statusCandidate =
    isBodyParserError(error) && typeof error.status === "number" ? error.status : undefined;

  if (statusCandidate && statusCandidate >= 400 && statusCandidate < 500) {
    errorResponse(res, statusCandidate, "BAD_REQUEST", "The request could not be processed");
    return;
  }

  log.error({ err: error }, "Unhandled request error");
  errorResponse(res, 500, "INTERNAL_ERROR", "Internal server error");
}
