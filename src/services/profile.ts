import { ObjectId, type Db } from "mongodb";
import type { QueryFilter } from "mongoose";
import { logger } from "../config/logger.js";
import { AppError } from "../lib/errors.js";
import {
  PHONE_REQUIRED_MESSAGE,
  normalizePhone,
} from "../lib/auth-policy.js";
import {
  accountHasPassword,
  findAuthUserById,
  resolveUserRole,
  toMeResponse,
  updateAuthProfile,
  type AuthProfileUpdate,
  type MeResponse,
} from "./auth-users.js";
import {
  attachUpload,
  findOwnedUpload,
  markUploadOrphaned,
  type UploadRecord,
} from "./uploads.js";
import { UploadModel, type UploadDocument } from "../models/upload.js";

export const PROFILE_IMAGE_PURPOSE = "profile" as const;

export interface UpdateSelfProfileInput {
  name?: string;
  phone?: string;
  /** Owned `profile` upload id to attach, or null to remove the photo. */
  imageUploadId?: string | null;
}

function isSameId(
  id: { toString(): string } | undefined,
  expected: string,
): boolean {
  return Boolean(id && id.toString() === expected);
}

function uploadNotFound(): AppError {
  return new AppError(
    404,
    "UPLOAD_NOT_FOUND",
    "The selected image could not be found.",
  );
}

/**
 * Claims a `profile` upload for the user's account. Re-sending the upload that
 * is already attached to this same user is idempotent (so a retried PATCH
 * after a lost response succeeds); any other attached upload conflicts.
 */
async function claimProfileUpload(
  userId: string,
  uploadId: string,
): Promise<UploadRecord> {
  const owned = await findOwnedUpload({
    uploadId,
    ownerId: userId,
    purposes: PROFILE_IMAGE_PURPOSE,
  });
  if (!owned) throw uploadNotFound();

  if (owned.attachedTo) {
    if (
      owned.attachedTo.kind === "user" &&
      isSameId(owned.attachedTo.id, userId)
    ) {
      return owned;
    }
    throw new AppError(
      409,
      "UPLOAD_ALREADY_ATTACHED",
      "This image is already attached to another record.",
    );
  }

  try {
    return await attachUpload({
      uploadId,
      ownerId: userId,
      purposes: PROFILE_IMAGE_PURPOSE,
      attachedTo: { kind: "user", id: userId },
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "UPLOAD_ALREADY_ATTACHED") {
      // A concurrent request may have attached this same owned asset to this
      // same user. Re-read once before reporting a genuine conflict.
      const refreshed = await findOwnedUpload({
        uploadId,
        ownerId: userId,
        purposes: PROFILE_IMAGE_PURPOSE,
      });
      if (
        refreshed?.attachedTo?.kind === "user" &&
        isSameId(refreshed.attachedTo.id, userId)
      ) {
        return refreshed;
      }
      throw error;
    }
    if (error instanceof AppError && error.code === "UPLOAD_NOT_FOUND") {
      throw uploadNotFound();
    }
    throw error;
  }
}

/**
 * Marks every other profile upload attached to this user orphaned after the
 * user document points at the new image (or null). ImgBB has no delete API,
 * so the row and its `deleteUrl` remain for manual cleanup. Best effort: a
 * cleanup failure must not turn a saved profile into an error response.
 */
async function orphanReplacedProfileUploads(
  userId: string,
  keepUploadId: string | null,
  reason: string,
): Promise<void> {
  try {
    const ownerId = new ObjectId(userId);
    const filter: QueryFilter<UploadDocument> = {
      owner: ownerId,
      purpose: PROFILE_IMAGE_PURPOSE,
      orphanedAt: null,
      "attachedTo.kind": "user",
      "attachedTo.id": ownerId,
    };
    if (keepUploadId) filter._id = { $ne: new ObjectId(keepUploadId) };

    const previous = await UploadModel.find(filter)
      .select({ _id: 1 })
      .lean<{ _id: ObjectId }[]>();
    for (const row of previous) {
      await markUploadOrphaned(row._id, reason);
    }
  } catch (error) {
    logger.warn(
      {
        userId,
        reason,
        errName: error instanceof Error ? error.name : typeof error,
      },
      "Could not orphan replaced profile uploads",
    );
  }
}

/**
 * Applies a validated self-profile edit. Email and role are never part of the
 * input; customers must end with a valid phone number. The returned payload
 * is the same authoritative `MeResponse` served by GET /api/me.
 */
export async function updateSelfProfile(
  db: Db,
  userId: string,
  input: UpdateSelfProfileInput,
): Promise<MeResponse> {
  const current = await findAuthUserById(db, userId);
  if (!current) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  const role = resolveUserRole(current);
  if (!role) {
    throw new AppError(403, "FORBIDDEN", "This account has an invalid role.");
  }

  const finalPhone =
    input.phone !== undefined ? input.phone : normalizePhone(current.phone);
  if (role === "customer" && !finalPhone) {
    throw new AppError(422, "VALIDATION_ERROR", "Validation failed", [
      { path: "phone", message: PHONE_REQUIRED_MESSAGE },
    ]);
  }

  let claimedUpload: UploadRecord | null = null;
  let imageUpdate: string | null | undefined;
  if (input.imageUploadId === null) {
    imageUpdate = null;
  } else if (typeof input.imageUploadId === "string") {
    claimedUpload = await claimProfileUpload(userId, input.imageUploadId);
    imageUpdate = claimedUpload.url;
  }

  const updates: AuthProfileUpdate = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.phone !== undefined) {
    updates.phone = finalPhone ?? input.phone;
  }
  if (imageUpdate !== undefined) updates.image = imageUpdate;

  const updated = await updateAuthProfile(db, userId, updates);
  if (!updated) {
    if (claimedUpload) {
      await markUploadOrphaned(
        claimedUpload._id,
        "profile-update-user-missing",
      );
    }
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }

  if (input.imageUploadId !== undefined) {
    await orphanReplacedProfileUploads(
      userId,
      claimedUpload?._id.toString() ?? null,
      input.imageUploadId === null
        ? "profile-image-removed"
        : "profile-image-replaced",
    );
  }

  const updatedRole = resolveUserRole(updated);
  if (!updatedRole) {
    throw new AppError(403, "FORBIDDEN", "This account has an invalid role.");
  }
  const hasPassword = await accountHasPassword(db, userId);
  return toMeResponse(updated, updatedRole, hasPassword);
}
