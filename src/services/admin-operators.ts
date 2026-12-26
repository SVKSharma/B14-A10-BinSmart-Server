import { ObjectId, type Collection, type Db } from "mongodb";
import type { QueryFilter } from "mongoose";
import { z } from "zod";
import { hashPassword } from "better-auth/crypto";
import { getAuth } from "../config/auth.js";
import { getDatabase } from "../config/database.js";
import { logger } from "../config/logger.js";
import { AppError } from "../lib/errors.js";
import {
  nameSchema,
  normalizePhone,
  passwordPolicyError,
  phoneSchema,
} from "../lib/auth-policy.js";
import {
  authUserCollection,
  type AuthUserDocument,
  type AuthUserRecord,
} from "./auth-users.js";
import {
  attachUpload,
  findOwnedUpload,
  markUploadOrphaned,
  type UploadRecord,
} from "./uploads.js";
import {
  UploadModel,
  type UploadDocument,
  type UploadPurpose,
} from "../models/upload.js";

export const ADMIN_OPERATORS_DEFAULT_LIMIT = 10;
export const ADMIN_OPERATORS_MAX_LIMIT = 50;
export const ADMIN_OPERATORS_SEARCH_MAX = 100;
export const ADMIN_OPERATOR_REQUESTS_LIMIT = 50;

export const ADMIN_OPERATOR_SORT_FIELDS = [
  "name",
  "email",
  "active",
  "createdAt",
  "updatedAt",
] as const;

/**
 * Assigned request statuses that still need operator work (or payment and
 * recycling follow-through). Deactivation is refused while any assigned
 * request is in one of these states, and delete is refused once any request
 * at all has ever been assigned (including these).
 */
export const OPERATOR_BLOCKING_STATUSES = [
  "APPROVED",
  "SCHEDULED",
  "COLLECTED",
  "AWAITING_PAYMENT",
  "PAID",
] as const;

const COLLECTION_REQUESTS_COLLECTION = "collectionrequests";
const OPERATOR_PROFILE_UPLOAD_PURPOSES: readonly UploadPurpose[] = [
  "operator-profile",
  "profile",
];
const ADMIN_OPERATOR_UPLOAD_PURPOSE: UploadPurpose = "operator-profile";
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

const emailSchema = z
  .string({ error: "Email is required." })
  .trim()
  .min(1, "Email is required.")
  .max(320, "Email must be 320 characters or fewer.")
  .transform((value) => value.toLowerCase())
  .pipe(z.email("Enter a valid email address."));

const temporaryPasswordSchema = z
  .string({ error: "Temporary password is required." })
  .superRefine((value, ctx) => {
    if (value.length === 0) {
      ctx.addIssue({ code: "custom", message: "Temporary password is required." });
      return;
    }
    const message = passwordPolicyError(value);
    if (message) ctx.addIssue({ code: "custom", message });
  });

const uploadIdSchema = z
  .string({ error: "Invalid image identifier." })
  .regex(OBJECT_ID_PATTERN, "Invalid image identifier.");

export const adminOperatorCreateSchema = z.strictObject({
  name: nameSchema,
  email: emailSchema,
  phone: phoneSchema,
  temporaryPassword: temporaryPasswordSchema,
  imageUploadId: z.union([uploadIdSchema, z.null()]).optional(),
});

export const adminOperatorUpdateSchema = z
  .strictObject({
    name: nameSchema.optional(),
    phone: phoneSchema.optional(),
    imageUploadId: z.union([uploadIdSchema, z.null()]).optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one field to update.",
  });

export const adminOperatorListQuerySchema = z.strictObject({
  page: z.coerce
    .number({ error: "Page must be a whole number." })
    .int("Page must be a whole number.")
    .min(1, "Page must be 1 or more.")
    .max(10_000, "Page is too large.")
    .default(1),
  limit: z.coerce
    .number({ error: "Limit must be a whole number." })
    .int("Limit must be a whole number.")
    .min(1, "Limit must be 1 or more.")
    .max(
      ADMIN_OPERATORS_MAX_LIMIT,
      `Limit cannot be more than ${ADMIN_OPERATORS_MAX_LIMIT}.`,
    )
    .default(ADMIN_OPERATORS_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      ADMIN_OPERATORS_SEARCH_MAX,
      `Search must be ${ADMIN_OPERATORS_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  active: z
    .enum(["true", "false"], { error: "Active filter must be true or false." })
    .optional(),
  sortBy: z
    .enum(ADMIN_OPERATOR_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

export type AdminOperatorCreateInput = z.infer<typeof adminOperatorCreateSchema>;
export type AdminOperatorUpdateInput = z.infer<typeof adminOperatorUpdateSchema>;
export type AdminOperatorListQuery = z.infer<typeof adminOperatorListQuerySchema>;

export interface AdminOperatorDto {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  image: string | null;
  active: boolean;
  mustChangePassword: boolean;
  disabledAt: string | null;
  /** All requests ever assigned to this operator. */
  assignedRequests: number;
  /** Assigned requests still in a non-terminal workflow status. */
  activeAssignments: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminOperatorStats {
  totalAssigned: number;
  activeAssignments: number;
  completedRequests: number;
  collectedRequests: number;
  collectedGrams: number;
  recyclableGrams: number;
  nonRecyclableGrams: number;
}

export interface AdminOperatorAssignedRequest {
  id: string;
  requestNumber: string;
  status: string;
  paymentStatus: string;
  customerName: string;
  preferredDate: string | null;
  preferredTimeSlot: string | null;
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  itemCount: number;
  totalEstimatedGrams: number;
  collectedGrams: number;
  assignedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminOperatorDetailDto extends AdminOperatorDto {
  stats: AdminOperatorStats;
  /**
   * The most recent assigned requests (up to `ADMIN_OPERATOR_REQUESTS_LIMIT`),
   * newest assignment first. `assignedRequests` above stays the lifetime count.
   */
  recentAssignedRequests: AdminOperatorAssignedRequest[];
  hasMoreAssignedRequests: boolean;
}

export interface AdminOperatorListMeta {
  page: number;
  limit: number;
  total: number;
  pages: number;
  counts: { all: number; active: number; inactive: number };
}

export interface AdminOperatorListResult {
  data: AdminOperatorDto[];
  meta: AdminOperatorListMeta;
}

interface OperatorRequestCountRecord {
  _id: ObjectId;
  assignedRequests: number;
  activeAssignments: number;
}

interface OperatorRequestRecord {
  _id: ObjectId;
  requestNumber?: string;
  status?: string;
  paymentStatus?: string;
  customerSnapshot?: { name?: string };
  pickup?: { preferredDate?: string; preferredTimeSlot?: string };
  items?: Array<{ estimatedGrams?: number; actualGrams?: number | null }>;
  estimatedFeePoisha?: number;
  finalFeePoisha?: number | null;
  assignedAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  return value ? toIso(value) : null;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; cause?: unknown };
  if (candidate.code === 11000) return true;
  return candidate.cause ? isDuplicateKeyError(candidate.cause) : false;
}

function operatorNotFound(): AppError {
  return new AppError(
    404,
    "OPERATOR_NOT_FOUND",
    "That operator account could not be found.",
  );
}

function emailTaken(): AppError {
  return new AppError(
    409,
    "EMAIL_TAKEN",
    "An account with this email already exists. Use a different email for the operator.",
    [{ path: "email", message: "An account with this email already exists." }],
  );
}

function uploadNotFound(): AppError {
  return new AppError(
    404,
    "UPLOAD_NOT_FOUND",
    "The selected image could not be found.",
  );
}

function uploadAlreadyAttached(): AppError {
  return new AppError(
    409,
    "UPLOAD_ALREADY_ATTACHED",
    "This image is already attached to another record.",
  );
}

function requestsCollection(db: Db = getDatabase()): Collection {
  return db.collection(COLLECTION_REQUESTS_COLLECTION);
}

function toOperatorObjectId(raw: string): ObjectId | null {
  if (!OBJECT_ID_PATTERN.test(raw)) return null;
  try {
    return new ObjectId(raw);
  } catch {
    return null;
  }
}

async function loadOperatorRecord(rawId: string): Promise<AuthUserRecord> {
  const id = toOperatorObjectId(rawId);
  if (!id) throw operatorNotFound();
  const record = await authUserCollection(getDatabase()).findOne({
    _id: id,
    role: "operator",
  });
  if (!record) throw operatorNotFound();
  return record;
}

function toAdminOperatorDto(
  record: AuthUserRecord,
  counts: { assignedRequests: number; activeAssignments: number },
): AdminOperatorDto {
  return {
    id: record._id.toString(),
    name: record.name,
    email: record.email,
    phone: normalizePhone(record.phone),
    image: record.image ?? null,
    active: !record.disabledAt,
    mustChangePassword: Boolean(record.mustChangePassword),
    disabledAt: toIsoOrNull(record.disabledAt),
    assignedRequests: counts.assignedRequests,
    activeAssignments: counts.activeAssignments,
    createdAt: toIso(record.createdAt),
    updatedAt: toIso(record.updatedAt),
  };
}

/** Assignment totals for a set of operator ids from the raw request collection. */
async function getAssignmentCountsByIds(
  ids: ObjectId[],
): Promise<Map<string, { assignedRequests: number; activeAssignments: number }>> {
  if (ids.length === 0) return new Map();
  const rows = await requestsCollection()
    .aggregate<OperatorRequestCountRecord>([
      { $match: { operator: { $in: ids } } },
      {
        $group: {
          _id: "$operator",
          assignedRequests: { $sum: 1 },
          activeAssignments: {
            $sum: {
              $cond: [
                { $in: ["$status", [...OPERATOR_BLOCKING_STATUSES]] },
                1,
                0,
              ],
            },
          },
        },
      },
    ])
    .toArray();
  return new Map(
    rows.map((row) => [
      String(row._id),
      {
        assignedRequests: row.assignedRequests,
        activeAssignments: row.activeAssignments,
      },
    ]),
  );
}

function operatorRequestItemsField(field: "actualGrams" | "recyclableGrams" | "nonRecyclableGrams") {
  return {
    $reduce: {
      input: { $ifNull: ["$items", []] },
      initialValue: 0,
      in: {
        $add: [
          "$$value",
          { $ifNull: [`$$this.${field}`, 0] },
        ],
      },
    },
  };
}

/** Collection and recycling totals across every request ever assigned to an operator. */
async function getOperatorStats(operatorId: ObjectId): Promise<AdminOperatorStats> {
  const [row] = await requestsCollection()
    .aggregate<{
      totalAssigned: number;
      activeAssignments: number;
      completedRequests: number;
      collectedRequests: number;
      collectedGrams: number;
      recyclableGrams: number;
      nonRecyclableGrams: number;
    }>([
      { $match: { operator: operatorId } },
      {
        $group: {
          _id: null,
          totalAssigned: { $sum: 1 },
          activeAssignments: {
            $sum: {
              $cond: [
                { $in: ["$status", [...OPERATOR_BLOCKING_STATUSES]] },
                1,
                0,
              ],
            },
          },
          completedRequests: {
            $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
          },
          collectedRequests: {
            $sum: {
              $cond: [
                { $ne: [{ $ifNull: ["$collection.collectedAt", null] }, null] },
                1,
                0,
              ],
            },
          },
          collectedGrams: { $sum: operatorRequestItemsField("actualGrams") },
          recyclableGrams: { $sum: operatorRequestItemsField("recyclableGrams") },
          nonRecyclableGrams: {
            $sum: operatorRequestItemsField("nonRecyclableGrams"),
          },
        },
      },
    ])
    .toArray();

  return {
    totalAssigned: row?.totalAssigned ?? 0,
    activeAssignments: row?.activeAssignments ?? 0,
    completedRequests: row?.completedRequests ?? 0,
    collectedRequests: row?.collectedRequests ?? 0,
    collectedGrams: row?.collectedGrams ?? 0,
    recyclableGrams: row?.recyclableGrams ?? 0,
    nonRecyclableGrams: row?.nonRecyclableGrams ?? 0,
  };
}

function toAssignedRequestSummary(
  record: OperatorRequestRecord,
): AdminOperatorAssignedRequest {
  const items = Array.isArray(record.items) ? record.items : [];
  let totalEstimatedGrams = 0;
  let collectedGrams = 0;
  for (const item of items) {
    if (typeof item.estimatedGrams === "number" && Number.isFinite(item.estimatedGrams)) {
      totalEstimatedGrams += item.estimatedGrams;
    }
    if (typeof item.actualGrams === "number" && Number.isFinite(item.actualGrams)) {
      collectedGrams += item.actualGrams;
    }
  }
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber ?? "",
    status: record.status ?? "",
    paymentStatus: record.paymentStatus ?? "",
    customerName: record.customerSnapshot?.name ?? "",
    preferredDate: record.pickup?.preferredDate ?? null,
    preferredTimeSlot: record.pickup?.preferredTimeSlot ?? null,
    estimatedFeePoisha:
      typeof record.estimatedFeePoisha === "number" ? record.estimatedFeePoisha : 0,
    finalFeePoisha:
      typeof record.finalFeePoisha === "number" ? record.finalFeePoisha : null,
    itemCount: items.length,
    totalEstimatedGrams,
    collectedGrams,
    assignedAt: toIsoOrNull(record.assignedAt),
    createdAt: record.createdAt ? toIso(record.createdAt) : new Date(0).toISOString(),
    updatedAt: record.updatedAt ? toIso(record.updatedAt) : new Date(0).toISOString(),
  };
}

/**
 * Admin operator list with server-side search (name, email, phone), active
 * filter, sorting and pagination. Only `role: "operator"` accounts are ever
 * returned; disabled accounts are inactive until reactivated. Sorting by
 * `active` descending means active first (null disabledAt first).
 */
export async function listAdminOperators(
  query: AdminOperatorListQuery,
): Promise<AdminOperatorListResult> {
  const db = getDatabase();
  const users = authUserCollection(db);

  const filter: Record<string, unknown> = { role: "operator" };
  if (query.active === "true") filter.disabledAt = null;
  if (query.active === "false") filter.disabledAt = { $ne: null };

  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: regex }, { email: regex }, { phone: regex }];
  }

  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sort: Record<string, 1 | -1> =
    query.sortBy === "active"
      ? { disabledAt: query.sortOrder === "desc" ? 1 : -1, _id: direction }
      : { [query.sortBy]: direction, _id: direction };
  const skip = (query.page - 1) * query.limit;

  const [records, total, allCount, activeCount] = await Promise.all([
    users
      .find(filter, { projection: { _id: 1, name: 1, email: 1, phone: 1, image: 1, role: 1, disabledAt: 1, mustChangePassword: 1, createdAt: 1, updatedAt: 1 } })
      .collation({ locale: "en", strength: 2 })
      .sort(sort)
      .skip(skip)
      .limit(query.limit)
      .toArray() as Promise<AuthUserRecord[]>,
    users.countDocuments(filter),
    users.countDocuments({ role: "operator" }),
    users.countDocuments({ role: "operator", disabledAt: null }),
  ]);

  const counts = await getAssignmentCountsByIds(records.map((record) => record._id));

  return {
    data: records.map((record) =>
      toAdminOperatorDto(
        record,
        counts.get(record._id.toString()) ?? {
          assignedRequests: 0,
          activeAssignments: 0,
        },
      ),
    ),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.max(1, Math.ceil(total / query.limit)),
      counts: {
        all: allCount,
        active: activeCount,
        inactive: Math.max(0, allCount - activeCount),
      },
    },
  };
}

/** One operator with profile, assigned request history and collection statistics. */
export async function getAdminOperatorDetail(
  operatorId: string,
): Promise<AdminOperatorDetailDto> {
  const record = await loadOperatorRecord(operatorId);
  const id = record._id;

  const [stats, requestRecords] = await Promise.all([
    getOperatorStats(id),
    requestsCollection()
      .find(
        { operator: id },
        {
          projection: {
            requestNumber: 1,
            status: 1,
            paymentStatus: 1,
            customerSnapshot: 1,
            pickup: 1,
            items: 1,
            estimatedFeePoisha: 1,
            finalFeePoisha: 1,
            assignedAt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      )
      .sort({ assignedAt: -1, createdAt: -1, _id: -1 })
      .limit(ADMIN_OPERATOR_REQUESTS_LIMIT + 1)
      .toArray() as Promise<OperatorRequestRecord[]>,
  ]);

  const hasMoreAssignedRequests = requestRecords.length > ADMIN_OPERATOR_REQUESTS_LIMIT;
  const recentAssignedRequests = requestRecords
    .slice(0, ADMIN_OPERATOR_REQUESTS_LIMIT)
    .map(toAssignedRequestSummary);

  return {
    ...toAdminOperatorDto(record, {
      assignedRequests: stats.totalAssigned,
      activeAssignments: stats.activeAssignments,
    }),
    stats,
    recentAssignedRequests,
    hasMoreAssignedRequests,
  };
}

interface ClaimedOperatorUpload {
  upload: UploadRecord;
  newlyAttached: boolean;
}

/**
 * Claims an admin-owned `operator-profile` upload and attaches it to the
 * operator's user record. Missing, wrong-purpose, orphaned and foreign
 * uploads are indistinguishable (404). Re-sending the upload already attached
 * to this operator is idempotent when editing.
 */
async function claimOperatorUpload(params: {
  actorId: string;
  uploadId: string;
  operatorId: string;
  allowSameOperator: boolean;
}): Promise<ClaimedOperatorUpload> {
  const { actorId, uploadId, operatorId, allowSameOperator } = params;
  const owned = await findOwnedUpload({
    uploadId,
    ownerId: actorId,
    purposes: ADMIN_OPERATOR_UPLOAD_PURPOSE,
  });
  if (!owned) throw uploadNotFound();

  const attachedToThisOperator =
    owned.attachedTo?.kind === "user" &&
    owned.attachedTo.id.toString() === operatorId;

  if (owned.attachedTo) {
    if (allowSameOperator && attachedToThisOperator) {
      return { upload: owned, newlyAttached: false };
    }
    throw uploadAlreadyAttached();
  }

  try {
    const attached = await attachUpload({
      uploadId,
      ownerId: actorId,
      purposes: ADMIN_OPERATOR_UPLOAD_PURPOSE,
      attachedTo: { kind: "user", id: operatorId },
    });
    return { upload: attached, newlyAttached: true };
  } catch (error) {
    if (error instanceof AppError && error.code === "UPLOAD_ALREADY_ATTACHED") {
      const refreshed = await findOwnedUpload({
        uploadId,
        ownerId: actorId,
        purposes: ADMIN_OPERATOR_UPLOAD_PURPOSE,
      });
      if (
        allowSameOperator &&
        refreshed?.attachedTo?.kind === "user" &&
        refreshed.attachedTo.id.toString() === operatorId
      ) {
        return { upload: refreshed, newlyAttached: false };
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
 * Marks the image uploads attached to an operator's user record orphaned
 * after the saved photo changes or the account is deleted. Covers both
 * admin-attached `operator-profile` assets and the operator's own `profile`
 * uploads. Best effort: ImgBB has no delete API, so rows and deleteUrl stay
 * for manual cleanup.
 */
async function orphanOperatorUploads(
  operatorId: string,
  reason: string,
  keepUploadId: string | null = null,
): Promise<void> {
  try {
    const userId = new ObjectId(operatorId);
    const filter: QueryFilter<UploadDocument> = {
      purpose: { $in: [...OPERATOR_PROFILE_UPLOAD_PURPOSES] },
      orphanedAt: null,
      "attachedTo.kind": "user",
      "attachedTo.id": userId,
    };
    if (keepUploadId) filter._id = { $ne: new ObjectId(keepUploadId) };
    const rows = await UploadModel.find(filter)
      .select({ _id: 1 })
      .lean<{ _id: ObjectId }[]>();
    for (const row of rows) {
      await markUploadOrphaned(row._id, reason);
    }
  } catch (error) {
    logger.warn(
      {
        operatorId,
        reason,
        errName: error instanceof Error ? error.name : typeof error,
      },
      "Could not orphan operator profile uploads",
    );
  }
}

interface AuthAccountDocument {
  _id: ObjectId;
  userId: ObjectId;
  accountId: string;
  providerId: string;
  password: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Creates a Better Auth credential account server-side for a new operator.
 * No operator session is created or forwarded. Email must be completely
 * unused across every role (409 EMAIL_TAKEN); existing customers are never
 * promoted or merged. The temporary password is hashed with Better Auth's
 * password hasher and `mustChangePassword` is set so the first sign-in must
 * choose a new one.
 */
export async function createAdminOperator(input: {
  actorId: string;
  data: AdminOperatorCreateInput;
}): Promise<AdminOperatorDetailDto> {
  const { actorId, data } = input;
  const db = getDatabase();
  const users = authUserCollection(db);
  const accounts = db.collection<AuthAccountDocument>("account");

  const existing = await users.findOne(
    { email: data.email },
    { projection: { _id: 1 } },
  );
  if (existing) throw emailTaken();

  // Validate the optional image before creating an account so bad uploads
  // never leave a partially created operator behind.
  if (data.imageUploadId) {
    const owned = await findOwnedUpload({
      uploadId: data.imageUploadId,
      ownerId: actorId,
      purposes: ADMIN_OPERATOR_UPLOAD_PURPOSE,
    });
    if (!owned) throw uploadNotFound();
    if (owned.attachedTo) throw uploadAlreadyAttached();
  }

  const passwordHash = await hashPassword(data.temporaryPassword);
  const userId = new ObjectId();
  const userIdText = userId.toString();
  const now = new Date();

  try {
    await users.insertOne({
      _id: userId,
      name: data.name,
      email: data.email,
      emailVerified: false,
      image: null,
      phone: data.phone,
      role: "operator",
      disabledAt: null,
      mustChangePassword: true,
      createdAt: now,
      updatedAt: now,
    } as AuthUserDocument & { _id: ObjectId });
  } catch (error) {
    if (isDuplicateKeyError(error)) throw emailTaken();
    throw error;
  }

  let claimed: ClaimedOperatorUpload | null = null;

  const rollBack = async (reason: string) => {
    if (claimed?.newlyAttached) {
      await markUploadOrphaned(claimed.upload._id, reason);
    }
    try {
      await accounts.deleteOne({ userId });
      await users.deleteOne({ _id: userId, role: "operator" });
    } catch (cleanupError) {
      logger.warn(
        {
          operatorId: userIdText,
          errName:
            cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
        },
        "Could not roll back operator account after creation failure",
      );
    }
  };

  try {
    await accounts.insertOne({
      _id: new ObjectId(),
      userId,
      accountId: userIdText,
      providerId: "credential",
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });

    if (data.imageUploadId) {
      claimed = await claimOperatorUpload({
        actorId,
        uploadId: data.imageUploadId,
        operatorId: userIdText,
        allowSameOperator: false,
      });
      const updated = await users.updateOne(
        { _id: userId, role: "operator" },
        { $set: { image: claimed.upload.url, updatedAt: new Date() } },
      );
      if (updated.matchedCount !== 1) {
        throw operatorNotFound();
      }
    }
  } catch (error) {
    await rollBack("operator-create-failed");
    if (error instanceof AppError) throw error;
    if (isDuplicateKeyError(error)) throw emailTaken();
    throw error;
  }

  return getAdminOperatorDetail(userIdText);
}

/**
 * Applies a validated partial edit (name, phone, profile image). Email, role,
 * password flags and disabled status are never accepted here. Sending `null`
 * for `imageUploadId` removes the saved photo and orphans its upload.
 */
export async function updateAdminOperator(input: {
  actorId: string;
  operatorId: string;
  data: AdminOperatorUpdateInput;
}): Promise<AdminOperatorDetailDto> {
  const { actorId, data } = input;
  const record = await loadOperatorRecord(input.operatorId);
  const idText = record._id.toString();

  const updates: Record<string, unknown> = {};
  if (data.name !== undefined) updates.name = data.name;
  if (data.phone !== undefined) updates.phone = data.phone;

  let claimed: ClaimedOperatorUpload | null = null;
  if (data.imageUploadId === null) {
    updates.image = null;
  } else if (typeof data.imageUploadId === "string") {
    claimed = await claimOperatorUpload({
      actorId,
      uploadId: data.imageUploadId,
      operatorId: idText,
      allowSameOperator: true,
    });
    updates.image = claimed.upload.url;
  }

  if (Object.keys(updates).length === 0) {
    return getAdminOperatorDetail(idText);
  }

  updates.updatedAt = new Date();
  try {
    const updated = await authUserCollection(getDatabase()).findOneAndUpdate(
      { _id: record._id, role: "operator" },
      { $set: updates },
      { returnDocument: "after" },
    );
    if (!updated) {
      if (claimed?.newlyAttached) {
        await markUploadOrphaned(claimed.upload._id, "operator-update-missing");
      }
      throw operatorNotFound();
    }
  } catch (error) {
    if (!(error instanceof AppError) && claimed?.newlyAttached) {
      await markUploadOrphaned(claimed.upload._id, "operator-update-failed");
    }
    throw error;
  }

  if (data.imageUploadId !== undefined) {
    await orphanOperatorUploads(
      idText,
      data.imageUploadId === null
        ? "operator-image-removed"
        : "operator-image-replaced",
      claimed?.upload._id.toString() ?? null,
    );
  }

  return getAdminOperatorDetail(idText);
}

async function revokeOperatorSessions(operatorId: string): Promise<void> {
  const context = await getAuth().$context;
  await context.internalAdapter.deleteUserSessions(operatorId);
}

/**
 * Deactivates an operator unless any assigned request is still non-terminal
 * (`APPROVED`, `SCHEDULED`, `COLLECTED`, `AWAITING_PAYMENT`, `PAID`). On
 * success all sessions are revoked and `disabledAt` is set; reactivating
 * clears `disabledAt` but never restores old sessions.
 */
export async function deactivateAdminOperator(
  operatorId: string,
): Promise<AdminOperatorDetailDto> {
  const record = await loadOperatorRecord(operatorId);
  const idText = record._id.toString();
  if (record.disabledAt) return getAdminOperatorDetail(idText);

  const blocking = await requestsCollection().findOne(
    {
      operator: record._id,
      status: { $in: [...OPERATOR_BLOCKING_STATUSES] },
    },
    { projection: { _id: 1 } },
  );
  if (blocking) {
    throw new AppError(
      409,
      "OPERATOR_ACTIVE_ASSIGNMENTS",
      "Reassign or complete this operator's active collection requests before deactivating the account.",
    );
  }

  const now = new Date();
  const updated = await authUserCollection(getDatabase()).findOneAndUpdate(
    { _id: record._id, role: "operator" },
    { $set: { disabledAt: now, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!updated) throw operatorNotFound();

  await revokeOperatorSessions(idText);
  return getAdminOperatorDetail(idText);
}

/** Reactivates a deactivated operator by clearing `disabledAt`. */
export async function activateAdminOperator(
  operatorId: string,
): Promise<AdminOperatorDetailDto> {
  const record = await loadOperatorRecord(operatorId);
  const idText = record._id.toString();
  if (!record.disabledAt) return getAdminOperatorDetail(idText);

  const updated = await authUserCollection(getDatabase()).findOneAndUpdate(
    { _id: record._id, role: "operator" },
    { $set: { disabledAt: null, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!updated) throw operatorNotFound();

  return getAdminOperatorDetail(idText);
}

/**
 * Deletes an operator account only when no collection request has ever been
 * assigned to them. Any assigned record (even a historical/cancelled one)
 * returns 409 OPERATOR_IN_USE and the account must be deactivated instead.
 * Sessions, credentials and the Better Auth user rows are removed, and any
 * attached operator image uploads are marked orphaned.
 */
export async function deleteAdminOperator(
  operatorId: string,
): Promise<{ id: string; deleted: true }> {
  const record = await loadOperatorRecord(operatorId);
  const idText = record._id.toString();

  const assigned = await requestsCollection().findOne(
    { operator: record._id },
    { projection: { _id: 1 } },
  );
  if (assigned) {
    throw new AppError(
      409,
      "OPERATOR_IN_USE",
      "This operator has assigned collection records. Deactivate the account instead of deleting it.",
    );
  }

  const context = await getAuth().$context;
  await context.internalAdapter.deleteUser(idText);
  await orphanOperatorUploads(idText, "operator-deleted");
  return { id: idText, deleted: true };
}

export type { AuthUserDocument };
