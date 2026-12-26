import { Types } from "mongoose";
import { fileTypeFromBuffer } from "file-type";
import { imageSize } from "image-size";
import { AppError } from "../lib/errors.js";
import { logger } from "../config/logger.js";
import type { UserRole } from "../lib/auth-policy.js";
import {
  UploadModel,
  type UploadDocument,
  type UploadFormat,
  type UploadPurpose,
} from "../models/upload.js";
import {
  ImgbbError,
  uploadToImgbb,
  type ImgbbUploadResult,
} from "./imgbb.js";

export const UPLOAD_FIELD_NAME = "image";
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8_000;
export const MAX_IMAGE_PIXELS = 40_000_000;

const ALLOWED_FORMATS: readonly UploadFormat[] = ["jpg", "png", "webp"];
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

const UPLOAD_PROVIDER_ERROR = "We couldn't upload your image right now. Please try again.";
const UPLOAD_TIMEOUT_ERROR = "The image host took too long to respond. Please try again.";

export interface UploadActor {
  userId: string;
  role: UserRole;
  onboardingComplete: boolean;
}

export const UPLOAD_PURPOSE_ROLES: Record<UploadPurpose, readonly UserRole[]> = {
  category: ["admin"],
  "operator-profile": ["admin"],
  profile: ["customer", "operator", "admin"],
  waste: ["customer"],
  "collection-proof": ["operator"],
};

export function assertUploadAccess(actor: UploadActor, purpose: UploadPurpose): void {
  const allowedRoles = UPLOAD_PURPOSE_ROLES[purpose];
  if (!allowedRoles.includes(actor.role)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "You do not have permission to upload this type of image.",
    );
  }
  if (purpose === "waste" && !actor.onboardingComplete) {
    throw new AppError(
      403,
      "PROFILE_INCOMPLETE",
      "Complete your phone number to continue.",
    );
  }
}

function imageValidationError(
  code: string,
  message: string,
  fieldMessage: string = message,
): AppError {
  return new AppError(422, code, message, [{ path: "image", message: fieldMessage }]);
}

export interface ValidatedImage {
  buffer: Buffer;
  bytes: number;
  format: UploadFormat;
  mime: string;
  width: number;
  height: number;
}

/**
 * Validates an uploaded image by content, not by its filename or client MIME:
 * magic bytes must be JPEG, PNG or WebP, the decoded dimensions must be sane,
 * and the real byte length must be within 4 MB.
 */
export async function validateUploadImage(buffer: Buffer): Promise<ValidatedImage> {
  if (!buffer || buffer.length === 0) {
    throw imageValidationError("VALIDATION_ERROR", "Choose an image to upload.");
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    const message = "Image must be 4 MB or smaller.";
    throw new AppError(413, "FILE_TOO_LARGE", message, [{ path: "image", message }]);
  }

  let detected: Awaited<ReturnType<typeof fileTypeFromBuffer>>;
  try {
    detected = await fileTypeFromBuffer(buffer);
  } catch {
    detected = undefined;
  }

  const format =
    detected?.mime === "image/jpeg"
      ? "jpg"
      : detected && (detected.ext === "png" || detected.ext === "webp")
        ? detected.ext
        : null;

  if (!format || !ALLOWED_FORMATS.includes(format) || !detected) {
    throw imageValidationError(
      "INVALID_IMAGE_TYPE",
      "Upload a JPG, PNG or WebP image.",
    );
  }

  let width: number;
  let height: number;
  try {
    const dimensions = imageSize(buffer);
    width = dimensions.width ?? 0;
    height = dimensions.height ?? 0;
  } catch {
    throw imageValidationError(
      "INVALID_IMAGE_DIMENSIONS",
      "That image file appears to be damaged. Try another image.",
    );
  }

  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw imageValidationError(
      "INVALID_IMAGE_DIMENSIONS",
      "That image file appears to be damaged. Try another image.",
    );
  }
  if (
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    throw imageValidationError(
      "INVALID_IMAGE_DIMENSIONS",
      "Image dimensions are too large (max 8000 px per side).",
    );
  }

  return {
    buffer,
    bytes: buffer.length,
    format,
    mime: detected.mime,
    width,
    height,
  };
}

function mapProviderError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof ImgbbError) {
    logger.warn(
      { kind: error.kind, providerStatus: error.providerStatus },
      "ImgBB upload failed",
    );
    if (error.kind === "timeout") {
      return new AppError(504, "UPLOAD_TIMEOUT", UPLOAD_TIMEOUT_ERROR);
    }
    return new AppError(502, "UPLOAD_FAILED", UPLOAD_PROVIDER_ERROR);
  }
  logger.error(
    { errName: error instanceof Error ? error.name : typeof error },
    "Unexpected upload provider failure",
  );
  return new AppError(502, "UPLOAD_FAILED", UPLOAD_PROVIDER_ERROR);
}

export interface UploadDto {
  id: string;
  purpose: UploadPurpose;
  url: string;
  publicId: string;
  width: number;
  height: number;
  bytes: number;
  format: UploadFormat;
  createdAt: string;
}

export type UploadRecord = UploadDocument & { _id: Types.ObjectId };

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toUploadDto(record: UploadRecord): UploadDto {
  return {
    id: record._id.toString(),
    purpose: record.purpose,
    url: record.url,
    publicId: record.publicId,
    width: record.width,
    height: record.height,
    bytes: record.bytes,
    format: record.format,
    createdAt: toIso(record.createdAt),
  };
}

export interface UploadImageDeps {
  /** Injectable provider call for tests; defaults to the ImgBB API client. */
  upload?: (image: ValidatedImage) => Promise<ImgbbUploadResult>;
}

export async function uploadPurposeImage(input: {
  actor: UploadActor;
  purpose: UploadPurpose;
  buffer: Buffer;
  deps?: UploadImageDeps;
}): Promise<UploadDto> {
  assertUploadAccess(input.actor, input.purpose);

  if (!OBJECT_ID_PATTERN.test(input.actor.userId)) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }

  const image = await validateUploadImage(input.buffer);

  let remote: ImgbbUploadResult;
  try {
    remote = input.deps?.upload
      ? await input.deps.upload(image)
      : await uploadToImgbb(image.buffer);
  } catch (error) {
    throw mapProviderError(error);
  }

  const created = await UploadModel.create({
    owner: new Types.ObjectId(input.actor.userId),
    purpose: input.purpose,
    url: remote.url,
    publicId: remote.id,
    deleteUrl: remote.deleteUrl,
    bytes: image.bytes,
    format: image.format,
    width: image.width,
    height: image.height,
    attachedTo: null,
    orphanedAt: null,
  });

  return toUploadDto(created.toObject() as UploadRecord);
}

function normalizePurposes(purposes: UploadPurpose | UploadPurpose[]): UploadPurpose[] {
  return Array.isArray(purposes) ? purposes : [purposes];
}

/**
 * Ownership check used by business services before saving an uploaded image
 * onto a record. Malformed ids return null (callers decide 400 vs 404);
 * another user's asset or a wrong-purpose asset is indistinguishable from a
 * missing one.
 */
export async function findOwnedUpload(params: {
  uploadId: string;
  ownerId: string;
  purposes: UploadPurpose | UploadPurpose[];
}): Promise<UploadRecord | null> {
  if (
    !OBJECT_ID_PATTERN.test(params.uploadId) ||
    !OBJECT_ID_PATTERN.test(params.ownerId)
  ) {
    return null;
  }
  const document = await UploadModel.findOne({
    _id: new Types.ObjectId(params.uploadId),
    owner: new Types.ObjectId(params.ownerId),
    purpose: { $in: normalizePurposes(params.purposes) },
    orphanedAt: null,
  }).lean<UploadRecord | null>();
  return document;
}

/**
 * Atomically attaches an owned, unattached, non-orphaned upload to a business
 * record. Used by later category/profile/request services when they save an
 * image reference.
 */
export async function attachUpload(params: {
  uploadId: string;
  ownerId: string;
  purposes: UploadPurpose | UploadPurpose[];
  attachedTo: { kind: string; id: string };
}): Promise<UploadRecord> {
  if (!OBJECT_ID_PATTERN.test(params.uploadId)) {
    throw new AppError(400, "BAD_REQUEST", "Invalid image identifier.");
  }
  if (!OBJECT_ID_PATTERN.test(params.ownerId) || !OBJECT_ID_PATTERN.test(params.attachedTo.id)) {
    throw new AppError(400, "BAD_REQUEST", "Invalid image attachment reference.");
  }

  const purposes = normalizePurposes(params.purposes);
  const filter = {
    _id: new Types.ObjectId(params.uploadId),
    owner: new Types.ObjectId(params.ownerId),
    purpose: { $in: purposes },
    orphanedAt: null,
    attachedTo: null,
  };

  const updated = await UploadModel.findOneAndUpdate(
    filter,
    {
      $set: {
        attachedTo: {
          kind: params.attachedTo.kind,
          id: new Types.ObjectId(params.attachedTo.id),
          at: new Date(),
        },
      },
    },
    { returnDocument: "after" },
  ).lean<UploadRecord | null>();

  if (updated) return updated;

  const existing = await UploadModel.findOne({
    _id: new Types.ObjectId(params.uploadId),
    owner: new Types.ObjectId(params.ownerId),
    purpose: { $in: purposes },
  }).lean<UploadRecord | null>();

  if (existing?.attachedTo) {
    throw new AppError(
      409,
      "UPLOAD_ALREADY_ATTACHED",
      "This image is already attached to another record.",
    );
  }
  throw new AppError(404, "UPLOAD_NOT_FOUND", "The selected image could not be found.");
}

/**
 * ImgBB API v1 has no documented server-side delete endpoint. Replacing an
 * image marks the old row orphaned and keeps its `deleteUrl` for manual
 * cleanup. Best effort: logs only the upload id and reason.
 */
export async function markUploadOrphaned(
  uploadId: string | Types.ObjectId,
  reason: string,
): Promise<void> {
  const id = typeof uploadId === "string" ? uploadId : uploadId.toString();
  if (!OBJECT_ID_PATTERN.test(id)) {
    logger.warn({ reason }, "Skipped orphaning upload with an invalid id");
    return;
  }
  try {
    await UploadModel.updateOne(
      { _id: new Types.ObjectId(id), orphanedAt: null },
      { $set: { orphanedAt: new Date(), attachedTo: null } },
    );
    logger.info({ uploadId: id, reason }, "Marked upload orphaned for manual cleanup");
  } catch (error) {
    logger.warn(
      { uploadId: id, reason, errName: error instanceof Error ? error.name : typeof error },
      "Could not mark upload orphaned",
    );
  }
}

/**
 * Marks the asset matching a saved image reference (publicId) orphaned.
 * Used when a replaceable image is replaced or removed on a record that
 * stores only `{ url, publicId }`. Best effort: logs only the reason/outcome.
 */
export async function markUploadOrphanedByPublicId(params: {
  publicId: string;
  ownerId: string;
  purposes: UploadPurpose | UploadPurpose[];
  reason: string;
}): Promise<void> {
  if (
    !params.publicId ||
    !OBJECT_ID_PATTERN.test(params.ownerId)
  ) {
    logger.warn({ reason: params.reason }, "Skipped orphaning upload by public id");
    return;
  }
  try {
    const result = await UploadModel.updateOne(
      {
        publicId: params.publicId,
        owner: new Types.ObjectId(params.ownerId),
        purpose: { $in: normalizePurposes(params.purposes) },
        orphanedAt: null,
      },
      { $set: { orphanedAt: new Date(), attachedTo: null } },
    );
    logger.info(
      { reason: params.reason, orphaned: result.modifiedCount === 1 },
      "Marked replaced upload orphaned for manual cleanup",
    );
  } catch (error) {
    logger.warn(
      { reason: params.reason, errName: error instanceof Error ? error.name : typeof error },
      "Could not mark replaced upload orphaned",
    );
  }
}

/** Public image reference stored on business records/snapshots. */
export function toImageRef(record: Pick<UploadRecord, "url" | "publicId">): {
  url: string;
  publicId: string;
} {
  return { url: record.url, publicId: record.publicId };
}
