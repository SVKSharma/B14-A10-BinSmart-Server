import { ObjectId, type Collection } from "mongodb";
import { z } from "zod";
import { getDatabase } from "../config/database.js";
import { logger } from "../config/logger.js";
import { AppError } from "../lib/errors.js";
import { UploadModel } from "../models/upload.js";
import {
  CATEGORY_ACCEPTED_EXAMPLE_MAX,
  CATEGORY_ACCEPTED_EXAMPLES_MAX,
  CATEGORY_ACCEPTED_EXAMPLES_MIN,
  CATEGORY_DESCRIPTION_MAX,
  CATEGORY_NAME_MAX,
  CATEGORY_PRICE_PER_KG_MAX_POISHA,
  CATEGORY_SLUG_MAX,
  CATEGORY_SLUG_PATTERN,
  WasteCategoryModel,
  type CategoryImage,
  type WasteCategoryDocument,
} from "../models/waste-category.js";
import {
  attachUpload,
  findOwnedUpload,
  markUploadOrphaned,
  toImageRef,
  type UploadRecord,
} from "./uploads.js";

export const ADMIN_CATEGORIES_DEFAULT_LIMIT = 10;
export const ADMIN_CATEGORIES_MAX_LIMIT = 50;
export const ADMIN_CATEGORIES_SEARCH_MAX = 100;

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const PRICE_INPUT_PATTERN = /^(\d{1,6})(?:\.(\d{1,2}))?$/;
const PRICE_INPUT_MESSAGE =
  "Enter a price from ৳0.01 to ৳100,000.00 with up to 2 decimals.";

/**
 * Collection request items reference their category in `items.category`
 * (ObjectId ref, alongside the immutable name/slug/image snapshot). The
 * delete guard reads that collection directly so referenced rows can only be
 * deactivated once request collection ships in Section 14.
 */
const COLLECTION_REQUESTS_COLLECTION = "collectionrequests";

type WithId<T> = T & { _id: ObjectId };

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parses a BDT price per kg (string or finite number, max 2 decimals) into
 * integer poisha without floating-point rounding. Returns null when invalid.
 */
export function parsePricePerKgToPoisha(value: unknown): number | null {
  let raw: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    raw = String(value).trim();
  } else if (typeof value === "string") {
    raw = value.trim();
  } else {
    return null;
  }
  const match = PRICE_INPUT_PATTERN.exec(raw);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = (match[2] ?? "").padEnd(2, "0");
  const poisha = whole * 100 + Number(fraction);
  if (
    !Number.isSafeInteger(poisha) ||
    poisha < 1 ||
    poisha > CATEGORY_PRICE_PER_KG_MAX_POISHA
  ) {
    return null;
  }
  return poisha;
}

/** 2500 → "25.00" (canonical BDT two-decimal form for edit forms). */
export function formatPricePerKg(poisha: number): string {
  return (poisha / 100).toFixed(2);
}

const categoryNameSchema = z
  .string({ error: "Category name is required." })
  .transform((value) => value.trim().replace(/\s+/g, " "))
  .pipe(
    z
      .string()
      .min(1, "Category name is required.")
      .max(
        CATEGORY_NAME_MAX,
        `Category name must be ${CATEGORY_NAME_MAX} characters or fewer.`,
      ),
  );

const categoryDescriptionSchema = z
  .string({ error: "Description is required." })
  .transform((value) => value.trim().replace(/\s+/g, " "))
  .pipe(
    z
      .string()
      .min(1, "Description is required.")
      .max(
        CATEGORY_DESCRIPTION_MAX,
        `Description must be ${CATEGORY_DESCRIPTION_MAX} characters or fewer.`,
      ),
  );

const acceptedExampleSchema = z
  .string({ error: "Accepted example must be text." })
  .transform((value) => value.trim().replace(/\s+/g, " "))
  .pipe(
    z
      .string()
      .min(1, "Accepted example cannot be empty.")
      .max(
        CATEGORY_ACCEPTED_EXAMPLE_MAX,
        `Each accepted example must be ${CATEGORY_ACCEPTED_EXAMPLE_MAX} characters or fewer.`,
      ),
  );

const acceptedExamplesSchema = z
  .array(acceptedExampleSchema, {
    error: "Add at least one accepted waste example.",
  })
  .min(
    CATEGORY_ACCEPTED_EXAMPLES_MIN,
    "Add at least one accepted waste example.",
  )
  .max(
    CATEGORY_ACCEPTED_EXAMPLES_MAX,
    `Add no more than ${CATEGORY_ACCEPTED_EXAMPLES_MAX} accepted examples.`,
  )
  .superRefine((examples, ctx) => {
    const seen = new Set<string>();
    examples.forEach((example, index) => {
      const key = example.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: "This accepted example is already listed.",
        });
      }
      seen.add(key);
    });
  });

const pricePerKgSchema = z
  .union([z.string(), z.number()], { error: "Price per kg is required." })
  .transform((value, ctx) => {
    const poisha = parsePricePerKgToPoisha(value);
    if (poisha === null) {
      ctx.addIssue({ code: "custom", message: PRICE_INPUT_MESSAGE });
      return z.NEVER;
    }
    return poisha;
  });

const imageUploadIdSchema = z
  .string({ error: "Category image upload is required." })
  .regex(OBJECT_ID_PATTERN, "Invalid image identifier.");

const activeSchema = z.boolean({
  error: "Active status must be true or false.",
});

export const adminCategoryCreateSchema = z.strictObject({
  name: categoryNameSchema,
  description: categoryDescriptionSchema,
  imageUploadId: imageUploadIdSchema,
  acceptedExamples: acceptedExamplesSchema,
  pricePerKg: pricePerKgSchema,
  active: activeSchema.optional(),
});

export const adminCategoryUpdateSchema = z
  .strictObject({
    name: categoryNameSchema.optional(),
    description: categoryDescriptionSchema.optional(),
    imageUploadId: imageUploadIdSchema.optional(),
    acceptedExamples: acceptedExamplesSchema.optional(),
    pricePerKg: pricePerKgSchema.optional(),
    active: activeSchema.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one field to update.",
  });

export const CATEGORY_SORT_FIELDS = [
  "name",
  "pricePerKgPoisha",
  "active",
  "createdAt",
  "updatedAt",
] as const;

export const adminCategoryListQuerySchema = z.strictObject({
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
      ADMIN_CATEGORIES_MAX_LIMIT,
      `Limit cannot be more than ${ADMIN_CATEGORIES_MAX_LIMIT}.`,
    )
    .default(ADMIN_CATEGORIES_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      ADMIN_CATEGORIES_SEARCH_MAX,
      `Search must be ${ADMIN_CATEGORIES_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  active: z
    .enum(["true", "false"], {
      error: "Active filter must be true or false.",
    })
    .optional(),
  sortBy: z
    .enum(CATEGORY_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

export type AdminCategoryCreateInput = z.infer<typeof adminCategoryCreateSchema>;
export type AdminCategoryUpdateInput = z.infer<typeof adminCategoryUpdateSchema>;
export type AdminCategoryListQuery = z.infer<typeof adminCategoryListQuerySchema>;

export interface AdminCategoryDto {
  id: string;
  name: string;
  slug: string;
  description: string;
  image: CategoryImage;
  acceptedExamples: string[];
  pricePerKgPoisha: number;
  /** Canonical BDT string with two decimals, e.g. "25.00". */
  pricePerKg: string;
  active: boolean;
  /** True when any collection request item references this category. */
  inUse: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminCategoryListMeta {
  page: number;
  limit: number;
  total: number;
  pages: number;
  counts: {
    all: number;
    active: number;
    inactive: number;
  };
}

export interface AdminCategoryListResult {
  data: AdminCategoryDto[];
  meta: AdminCategoryListMeta;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function categoryNotFound(): AppError {
  return new AppError(
    404,
    "CATEGORY_NOT_FOUND",
    "That waste category could not be found.",
  );
}

function uploadNotFound(): AppError {
  return new AppError(
    404,
    "UPLOAD_NOT_FOUND",
    "The selected image could not be found.",
  );
}

function toCategoryObjectId(raw: string): ObjectId {
  if (!OBJECT_ID_PATTERN.test(raw)) throw categoryNotFound();
  return new ObjectId(raw);
}

function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === 11000,
  );
}

function categoryRequestsCollection(): Collection {
  return getDatabase().collection(COLLECTION_REQUESTS_COLLECTION);
}

async function findInUseCategoryIds(ids: ObjectId[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const references = await categoryRequestsCollection().distinct("items.category", {
    "items.category": { $in: ids },
  });
  return new Set(references.map((value) => String(value)));
}

async function isCategoryInUse(id: ObjectId): Promise<boolean> {
  const reference = await categoryRequestsCollection().findOne(
    { "items.category": id },
    { projection: { _id: 1 } },
  );
  return reference !== null;
}

function toAdminCategoryDto(
  record: WithId<WasteCategoryDocument>,
  inUse: boolean,
): AdminCategoryDto {
  return {
    id: record._id.toString(),
    name: record.name,
    slug: record.slug,
    description: record.description,
    image: {
      url: record.image.url,
      publicId: record.image.publicId,
    },
    acceptedExamples: [...record.acceptedExamples],
    pricePerKgPoisha: record.pricePerKgPoisha,
    pricePerKg: formatPricePerKg(record.pricePerKgPoisha),
    active: record.active,
    inUse,
    createdAt: toIso(record.createdAt),
    updatedAt: toIso(record.updatedAt),
  };
}

/** URL-safe slug generated from the category name; existing slugs are stable. */
export function slugifyCategoryName(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, CATEGORY_SLUG_MAX - 4)
    .replace(/-+$/g, "");
  return base || "category";
}

async function nextUniqueCategorySlug(base: string): Promise<string> {
  for (let suffix = 1; suffix <= 1_000; suffix += 1) {
    const suffixText = suffix === 1 ? "" : `-${suffix}`;
    const stem = base
      .slice(0, CATEGORY_SLUG_MAX - suffixText.length)
      .replace(/-+$/g, "");
    const candidate = `${stem || "category"}${suffixText}`;
    if (!CATEGORY_SLUG_PATTERN.test(candidate)) continue;
    const exists = await WasteCategoryModel.exists({
      slug: candidate,
      deletedAt: null,
    });
    if (!exists) return candidate;
  }
  throw new AppError(
    409,
    "CONFLICT",
    "Could not generate a unique slug for that category name.",
  );
}

interface ClaimedCategoryUpload {
  upload: UploadRecord;
  newlyAttached: boolean;
}

/**
 * Claims an owned, non-orphaned `category` upload for a category. Re-sending
 * the upload already attached to the same category is idempotent; any other
 * attached upload conflicts. Foreign/wrong-purpose/missing uploads are
 * indistinguishable (404).
 */
async function claimCategoryUpload(params: {
  actorId: string;
  uploadId: string;
  categoryId: string;
  allowSameCategory: boolean;
}): Promise<ClaimedCategoryUpload> {
  const { actorId, uploadId, categoryId, allowSameCategory } = params;
  const owned = await findOwnedUpload({
    uploadId,
    ownerId: actorId,
    purposes: "category",
  });
  if (!owned) throw uploadNotFound();

  const attachedToThisCategory =
    owned.attachedTo?.kind === "category" &&
    owned.attachedTo.id.toString() === categoryId;

  if (owned.attachedTo) {
    if (allowSameCategory && attachedToThisCategory) {
      return { upload: owned, newlyAttached: false };
    }
    throw new AppError(
      409,
      "UPLOAD_ALREADY_ATTACHED",
      "This image is already attached to another record.",
    );
  }

  try {
    const attached = await attachUpload({
      uploadId,
      ownerId: actorId,
      purposes: "category",
      attachedTo: { kind: "category", id: categoryId },
    });
    return { upload: attached, newlyAttached: true };
  } catch (error) {
    if (error instanceof AppError && error.code === "UPLOAD_ALREADY_ATTACHED") {
      // A concurrent request may have attached the same owned asset to this
      // same category. Re-read once before reporting a genuine conflict.
      const refreshed = await findOwnedUpload({
        uploadId,
        ownerId: actorId,
        purposes: "category",
      });
      if (
        allowSameCategory &&
        refreshed?.attachedTo?.kind === "category" &&
        refreshed.attachedTo.id.toString() === categoryId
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
 * Marks uploads attached to a category orphaned (best effort). ImgBB has no
 * delete API, so the upload row and its `deleteUrl` stay for manual cleanup.
 */
async function orphanAttachedCategoryUploads(
  categoryId: string,
  reason: string,
  options: { publicId?: string; keepUploadId?: string } = {},
): Promise<void> {
  try {
    const filter: Record<string, unknown> = {
      purpose: "category",
      orphanedAt: null,
      "attachedTo.kind": "category",
      "attachedTo.id": new ObjectId(categoryId),
    };
    if (options.publicId) filter.publicId = options.publicId;
    if (options.keepUploadId) {
      filter._id = { $ne: new ObjectId(options.keepUploadId) };
    }
    const previous = await UploadModel.find(filter)
      .select({ _id: 1 })
      .lean<{ _id: ObjectId }[]>();
    for (const row of previous) {
      await markUploadOrphaned(row._id, reason);
    }
  } catch (error) {
    logger.warn(
      {
        categoryId,
        reason,
        errName: error instanceof Error ? error.name : typeof error,
      },
      "Could not orphan category uploads",
    );
  }
}

/**
 * Admin category list with server-side search, status filter, sorting and
 * pagination. Soft-deleted rows never appear; counts ignore the active
 * filters so the summary always reflects the whole live catalog.
 */
export async function listAdminCategories(
  query: AdminCategoryListQuery,
): Promise<AdminCategoryListResult> {
  const filter: Record<string, unknown> = { deletedAt: null };
  if (query.active === "true") filter.active = true;
  if (query.active === "false") filter.active = false;

  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: regex }, { slug: regex }, { description: regex }];
  }

  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sort: Record<string, 1 | -1> = {
    [query.sortBy]: direction,
    _id: direction,
  };
  const skip = (query.page - 1) * query.limit;

  const [records, total, allCount, activeCount] = await Promise.all([
    WasteCategoryModel.find(filter)
      .collation({ locale: "en", strength: 2 })
      .sort(sort)
      .skip(skip)
      .limit(query.limit)
      .lean<WithId<WasteCategoryDocument>[]>(),
    WasteCategoryModel.countDocuments(filter),
    WasteCategoryModel.countDocuments({ deletedAt: null }),
    WasteCategoryModel.countDocuments({ deletedAt: null, active: true }),
  ]);

  const inUse = await findInUseCategoryIds(
    records.map((record) => new ObjectId(record._id.toString())),
  );

  return {
    data: records.map((record) =>
      toAdminCategoryDto(record, inUse.has(record._id.toString())),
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

/** One non-deleted category (active or inactive) by id. */
export async function getAdminCategory(
  categoryId: string,
): Promise<AdminCategoryDto> {
  const id = toCategoryObjectId(categoryId);
  const record = await WasteCategoryModel.findOne({
    _id: id,
    deletedAt: null,
  }).lean<WithId<WasteCategoryDocument> | null>();
  if (!record) throw categoryNotFound();
  return toAdminCategoryDto(record, await isCategoryInUse(id));
}

/**
 * Creates a category from an owned `category` upload. The slug is generated
 * from the name (retrying with a numeric suffix on a concurrent duplicate);
 * the image upload is attached to the new category id before insert.
 */
export async function createAdminCategory(input: {
  actorId: string;
  data: AdminCategoryCreateInput;
}): Promise<AdminCategoryDto> {
  const { actorId, data } = input;
  const categoryId = new ObjectId();
  const claimed = await claimCategoryUpload({
    actorId,
    uploadId: data.imageUploadId,
    categoryId: categoryId.toString(),
    allowSameCategory: false,
  });

  const baseSlug = slugifyCategoryName(data.name);
  let created = false;
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = await nextUniqueCategorySlug(baseSlug);
    try {
      await WasteCategoryModel.create({
        _id: categoryId,
        name: data.name,
        slug,
        description: data.description,
        image: toImageRef(claimed.upload),
        acceptedExamples: data.acceptedExamples,
        pricePerKgPoisha: data.pricePerKg,
        active: data.active ?? true,
        deletedAt: null,
      });
      created = true;
      break;
    } catch (error) {
      lastError = error;
      if (isDuplicateKeyError(error)) continue;
      break;
    }
  }

  if (!created) {
    await markUploadOrphaned(claimed.upload._id, "category-create-failed");
    if (isDuplicateKeyError(lastError)) {
      throw new AppError(
        409,
        "CONFLICT",
        "A category with a conflicting slug already exists. Please try again.",
      );
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("Category creation failed.");
  }

  return getAdminCategory(categoryId.toString());
}

/**
 * Applies a validated partial edit. Replacing the image attaches the new
 * owned upload and marks the previous upload row orphaned (best effort).
 * The slug stays stable so public links keep working after a rename.
 */
export async function updateAdminCategory(input: {
  actorId: string;
  categoryId: string;
  data: AdminCategoryUpdateInput;
}): Promise<AdminCategoryDto> {
  const { actorId, data } = input;
  const id = toCategoryObjectId(input.categoryId);
  const idText = id.toString();
  const existing = await WasteCategoryModel.findOne({
    _id: id,
    deletedAt: null,
  }).lean<WithId<WasteCategoryDocument> | null>();
  if (!existing) throw categoryNotFound();

  const updates: Record<string, unknown> = {};
  if (data.name !== undefined) updates.name = data.name;
  if (data.description !== undefined) updates.description = data.description;
  if (data.acceptedExamples !== undefined) {
    updates.acceptedExamples = data.acceptedExamples;
  }
  if (data.pricePerKg !== undefined) updates.pricePerKgPoisha = data.pricePerKg;
  if (data.active !== undefined) updates.active = data.active;

  let claimed: ClaimedCategoryUpload | null = null;
  let previousPublicId: string | null = null;
  if (data.imageUploadId !== undefined) {
    claimed = await claimCategoryUpload({
      actorId,
      uploadId: data.imageUploadId,
      categoryId: idText,
      allowSameCategory: true,
    });
    const nextImage: CategoryImage = toImageRef(claimed.upload);
    const sameImage =
      existing.image.url === nextImage.url &&
      existing.image.publicId === nextImage.publicId;
    if (!sameImage) {
      previousPublicId = existing.image.publicId;
      updates.image = nextImage;
    }
  }

  if (Object.keys(updates).length === 0) {
    return getAdminCategory(idText);
  }

  try {
    const updated = await WasteCategoryModel.findOneAndUpdate(
      { _id: id, deletedAt: null },
      { $set: updates },
      { returnDocument: "after", runValidators: true },
    ).lean<WithId<WasteCategoryDocument> | null>();
    if (!updated) {
      if (claimed?.newlyAttached) {
        await markUploadOrphaned(claimed.upload._id, "category-update-missing");
      }
      throw categoryNotFound();
    }
    if (previousPublicId !== null) {
      await orphanAttachedCategoryUploads(idText, "category-image-replaced", {
        publicId: previousPublicId,
        keepUploadId: claimed?.upload._id.toString(),
      });
    }
  } catch (error) {
    if (!(error instanceof AppError) && claimed?.newlyAttached) {
      await markUploadOrphaned(claimed.upload._id, "category-update-failed");
    }
    throw error;
  }

  return getAdminCategory(idText);
}

/**
 * Deletes an unused category (soft delete via `deletedAt`, releasing its
 * slug) or rejects with 409 CATEGORY_IN_USE when any collection request item
 * references it — those rows must be deactivated instead. Attached uploads
 * are marked orphaned for manual ImgBB cleanup.
 */
export async function deleteAdminCategory(
  categoryId: string,
): Promise<{ id: string; deleted: true }> {
  const id = toCategoryObjectId(categoryId);
  const idText = id.toString();
  const existing = await WasteCategoryModel.findOne({
    _id: id,
    deletedAt: null,
  })
    .select({ _id: 1 })
    .lean<{ _id: ObjectId } | null>();
  if (!existing) throw categoryNotFound();

  if (await isCategoryInUse(id)) {
    throw new AppError(
      409,
      "CATEGORY_IN_USE",
      "This category is used in collection records. Deactivate it instead of deleting.",
    );
  }

  const updated = await WasteCategoryModel.findOneAndUpdate(
    { _id: id, deletedAt: null },
    { $set: { deletedAt: new Date(), active: false } },
    { returnDocument: "after" },
  ).lean<WithId<WasteCategoryDocument> | null>();
  if (!updated) throw categoryNotFound();

  await orphanAttachedCategoryUploads(idText, "category-deleted");
  return { id: idText, deleted: true };
}
