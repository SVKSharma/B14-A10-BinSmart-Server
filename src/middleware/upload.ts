import multer from "multer";
import type { RequestHandler } from "express";
import { AppError } from "../lib/errors.js";
import { MAX_UPLOAD_BYTES, UPLOAD_FIELD_NAME } from "../services/uploads.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
    fields: 4,
    fieldSize: 256,
    parts: 6,
  },
});

const singleImage = upload.single(UPLOAD_FIELD_NAME);

function mapMulterError(error: unknown): AppError | null {
  if (!(error instanceof multer.MulterError)) return null;

  switch (error.code) {
    case "LIMIT_FILE_SIZE":
      return new AppError(413, "FILE_TOO_LARGE", "Image must be 4 MB or smaller.", [
        { path: UPLOAD_FIELD_NAME, message: "Image must be 4 MB or smaller." },
      ]);
    case "LIMIT_FILE_COUNT":
    case "LIMIT_UNEXPECTED_FILE":
      return new AppError(422, "VALIDATION_ERROR", "Upload exactly one image in the image field.", [
        { path: UPLOAD_FIELD_NAME, message: "Upload one image using the image field." },
      ]);
    case "LIMIT_FIELD_VALUE":
      return new AppError(422, "VALIDATION_ERROR", "Form field value is too long.");
    case "LIMIT_PART_COUNT":
    case "LIMIT_FIELD_COUNT":
      return new AppError(422, "VALIDATION_ERROR", "Too many form parts were sent.");
    default:
      return new AppError(400, "BAD_REQUEST", "The upload request could not be processed.");
  }
}

/**
 * Parses one multipart image into memory before the route validates its
 * content. Always mount after `requireAuth` so unauthenticated requests are
 * rejected before any multipart body is read.
 */
export const parseImageUpload: RequestHandler = (req, res, next) => {
  singleImage(req, res, (error: unknown) => {
    if (!error) {
      next();
      return;
    }
    const mapped = mapMulterError(error);
    if (mapped) {
      next(mapped);
      return;
    }
    next(error);
  });
};
