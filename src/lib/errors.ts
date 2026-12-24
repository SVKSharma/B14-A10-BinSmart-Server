export interface ErrorField {
  path: string;
  message: string;
}

/**
 * Typed application error thrown by services/middleware. The error handler
 * uses `statusCode`, `code` and optional `fields` in the JSON response.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fields?: ErrorField[];

  constructor(statusCode: number, code: string, message: string, fields?: ErrorField[]) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.fields = fields;
  }
}
