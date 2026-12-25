import { ObjectId, type Collection } from "mongodb";
import { z } from "zod";
import { getDatabase } from "../config/database.js";
import { AppError } from "../lib/errors.js";
import {
  SERVICE_AREA_CITY_MAX,
  SERVICE_AREA_DESCRIPTION_MAX,
  SERVICE_AREA_NAME_MAX,
  ServiceAreaModel,
  type ServiceAreaDocument,
} from "../models/service-area.js";
import {
  RECYCLING_CENTER_ADDRESS_MAX,
  RECYCLING_CENTER_DESCRIPTION_MAX,
  RECYCLING_CENTER_NAME_MAX,
  RecyclingCenterModel,
  type RecyclingCenterDocument,
} from "../models/recycling-center.js";

export const ADMIN_LOCATIONS_DEFAULT_LIMIT = 10;
export const ADMIN_LOCATIONS_MAX_LIMIT = 50;
export const ADMIN_LOCATIONS_SEARCH_MAX = 100;

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const COLLECTION_REQUESTS_COLLECTION = "collectionrequests";

/**
 * Saved references on collection requests (Section 14): the pickup area lives
 * at `serviceArea.id`, and each processed item may store the recycling center
 * at `items.recyclingCenter.id`. Guards read the raw collection so admin
 * deletes can never break existing requests.
 */
const AREA_REFERENCE_PATH = "serviceArea.id";
const CENTER_REFERENCE_PATH = "items.recyclingCenter.id";

type WithId<T> = T & { _id: ObjectId };

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function textSchema(max: number, requiredMessage: string, maxMessage: string) {
  return z
    .string({ error: requiredMessage })
    .transform(normalizeText)
    .pipe(
      z
        .string()
        .min(1, requiredMessage)
        .max(max, maxMessage),
    );
}

const areaNameSchema = textSchema(
  SERVICE_AREA_NAME_MAX,
  "Area name is required.",
  `Area name must be ${SERVICE_AREA_NAME_MAX} characters or fewer.`,
);
const areaCitySchema = textSchema(
  SERVICE_AREA_CITY_MAX,
  "City or district is required.",
  `City or district must be ${SERVICE_AREA_CITY_MAX} characters or fewer.`,
);
const areaDescriptionSchema = textSchema(
  SERVICE_AREA_DESCRIPTION_MAX,
  "Description is required.",
  `Description must be ${SERVICE_AREA_DESCRIPTION_MAX} characters or fewer.`,
);
const activeSchema = z.boolean({
  error: "Active status must be true or false.",
});

export const adminAreaCreateSchema = z.strictObject({
  name: areaNameSchema,
  city: areaCitySchema,
  description: areaDescriptionSchema,
  active: activeSchema.optional(),
});

export const adminAreaUpdateSchema = z
  .strictObject({
    name: areaNameSchema.optional(),
    city: areaCitySchema.optional(),
    description: areaDescriptionSchema.optional(),
    active: activeSchema.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one field to update.",
  });

const centerNameSchema = textSchema(
  RECYCLING_CENTER_NAME_MAX,
  "Center name is required.",
  `Center name must be ${RECYCLING_CENTER_NAME_MAX} characters or fewer.`,
);
const centerAddressSchema = textSchema(
  RECYCLING_CENTER_ADDRESS_MAX,
  "Address is required.",
  `Address must be ${RECYCLING_CENTER_ADDRESS_MAX} characters or fewer.`,
);
const centerDescriptionSchema = textSchema(
  RECYCLING_CENTER_DESCRIPTION_MAX,
  "Description is required.",
  `Description must be ${RECYCLING_CENTER_DESCRIPTION_MAX} characters or fewer.`,
);

export const adminCenterCreateSchema = z.strictObject({
  name: centerNameSchema,
  address: centerAddressSchema,
  description: centerDescriptionSchema,
  active: activeSchema.optional(),
});

export const adminCenterUpdateSchema = z
  .strictObject({
    name: centerNameSchema.optional(),
    address: centerAddressSchema.optional(),
    description: centerDescriptionSchema.optional(),
    active: activeSchema.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one field to update.",
  });

export const AREA_SORT_FIELDS = [
  "name",
  "city",
  "active",
  "createdAt",
  "updatedAt",
] as const;
export const CENTER_SORT_FIELDS = [
  "name",
  "address",
  "active",
  "createdAt",
  "updatedAt",
] as const;

const listBaseShape = {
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
      ADMIN_LOCATIONS_MAX_LIMIT,
      `Limit cannot be more than ${ADMIN_LOCATIONS_MAX_LIMIT}.`,
    )
    .default(ADMIN_LOCATIONS_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      ADMIN_LOCATIONS_SEARCH_MAX,
      `Search must be ${ADMIN_LOCATIONS_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  active: z
    .enum(["true", "false"], {
      error: "Active filter must be true or false.",
    })
    .optional(),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
};

export const adminAreaListQuerySchema = z.strictObject({
  ...listBaseShape,
  sortBy: z
    .enum(AREA_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
});

export const adminCenterListQuerySchema = z.strictObject({
  ...listBaseShape,
  sortBy: z
    .enum(CENTER_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
});

export type AdminAreaCreateInput = z.infer<typeof adminAreaCreateSchema>;
export type AdminAreaUpdateInput = z.infer<typeof adminAreaUpdateSchema>;
export type AdminCenterCreateInput = z.infer<typeof adminCenterCreateSchema>;
export type AdminCenterUpdateInput = z.infer<typeof adminCenterUpdateSchema>;
export type AdminAreaListQuery = z.infer<typeof adminAreaListQuerySchema>;
export type AdminCenterListQuery = z.infer<typeof adminCenterListQuerySchema>;

export interface AdminAreaDto {
  id: string;
  name: string;
  city: string;
  description: string;
  active: boolean;
  inUse: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminCenterDto {
  id: string;
  name: string;
  address: string;
  description: string;
  active: boolean;
  inUse: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminLocationListMeta {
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

export interface AdminLocationListResult<T> {
  data: T[];
  meta: AdminLocationListMeta;
}

export type AdminAreaListResult = AdminLocationListResult<AdminAreaDto>;
export type AdminCenterListResult = AdminLocationListResult<AdminCenterDto>;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toObjectId(raw: string, notFound: () => AppError): ObjectId {
  if (!OBJECT_ID_PATTERN.test(raw)) throw notFound();
  return new ObjectId(raw);
}

function areaNotFound(): AppError {
  return new AppError(404, "AREA_NOT_FOUND", "That service area could not be found.");
}

function centerNotFound(): AppError {
  return new AppError(
    404,
    "CENTER_NOT_FOUND",
    "That recycling center could not be found.",
  );
}

function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === 11000,
  );
}

function requestsCollection(): Collection {
  return getDatabase().collection(COLLECTION_REQUESTS_COLLECTION);
}

async function findInUseIds(ids: ObjectId[], path: string): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const references = await requestsCollection().distinct(path, {
    [path]: { $in: ids },
  });
  return new Set(references.map((value) => String(value)));
}

async function isInUse(id: ObjectId, path: string): Promise<boolean> {
  const reference = await requestsCollection().findOne(
    { [path]: id },
    { projection: { _id: 1 } },
  );
  return reference !== null;
}

function exactInsensitive(value: string): RegExp {
  return new RegExp(`^${escapeRegex(value)}$`, "i");
}

function toAdminAreaDto(record: WithId<ServiceAreaDocument>, inUse: boolean): AdminAreaDto {
  return {
    id: record._id.toString(),
    name: record.name,
    city: record.city,
    description: record.description,
    active: record.active,
    inUse,
    createdAt: toIso(record.createdAt),
    updatedAt: toIso(record.updatedAt),
  };
}

function toAdminCenterDto(
  record: WithId<RecyclingCenterDocument>,
  inUse: boolean,
): AdminCenterDto {
  return {
    id: record._id.toString(),
    name: record.name,
    address: record.address,
    description: record.description,
    active: record.active,
    inUse,
    createdAt: toIso(record.createdAt),
    updatedAt: toIso(record.updatedAt),
  };
}

async function assertAreaAvailable(
  name: string,
  city: string,
  excludeId?: ObjectId,
): Promise<void> {
  const filter: Record<string, unknown> = {
    deletedAt: null,
    name: exactInsensitive(name),
    city: exactInsensitive(city),
  };
  if (excludeId) filter._id = { $ne: excludeId };
  const existing = await ServiceAreaModel.exists(filter);
  if (existing) {
    throw new AppError(
      409,
      "CONFLICT",
      "A service area with that name already exists in this city.",
    );
  }
}

async function assertCenterAvailable(
  name: string,
  excludeId?: ObjectId,
): Promise<void> {
  const filter: Record<string, unknown> = {
    deletedAt: null,
    name: exactInsensitive(name),
  };
  if (excludeId) filter._id = { $ne: excludeId };
  const existing = await RecyclingCenterModel.exists(filter);
  if (existing) {
    throw new AppError(
      409,
      "CONFLICT",
      "A recycling center with that name already exists.",
    );
  }
}

/** Admin service area list with server-side search, filter, sort and pagination. */
export async function listAdminAreas(
  query: AdminAreaListQuery,
): Promise<AdminAreaListResult> {
  const filter: Record<string, unknown> = { deletedAt: null };
  if (query.active === "true") filter.active = true;
  if (query.active === "false") filter.active = false;
  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: regex }, { city: regex }, { description: regex }];
  }
  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sort: Record<string, 1 | -1> = {
    [query.sortBy]: direction,
    _id: direction,
  };
  const [records, total, allCount, activeCount] = await Promise.all([
    ServiceAreaModel.find(filter)
      .collation({ locale: "en", strength: 2 })
      .sort(sort)
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean<WithId<ServiceAreaDocument>[]>(),
    ServiceAreaModel.countDocuments(filter),
    ServiceAreaModel.countDocuments({ deletedAt: null }),
    ServiceAreaModel.countDocuments({ deletedAt: null, active: true }),
  ]);
  const inUse = await findInUseIds(
    records.map((record) => new ObjectId(record._id.toString())),
    AREA_REFERENCE_PATH,
  );
  return {
    data: records.map((record) =>
      toAdminAreaDto(record, inUse.has(record._id.toString())),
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

/** Admin recycling center list with server-side search, filter, sort and pagination. */
export async function listAdminCenters(
  query: AdminCenterListQuery,
): Promise<AdminCenterListResult> {
  const filter: Record<string, unknown> = { deletedAt: null };
  if (query.active === "true") filter.active = true;
  if (query.active === "false") filter.active = false;
  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: regex }, { address: regex }, { description: regex }];
  }
  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sort: Record<string, 1 | -1> = {
    [query.sortBy]: direction,
    _id: direction,
  };
  const [records, total, allCount, activeCount] = await Promise.all([
    RecyclingCenterModel.find(filter)
      .collation({ locale: "en", strength: 2 })
      .sort(sort)
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean<WithId<RecyclingCenterDocument>[]>(),
    RecyclingCenterModel.countDocuments(filter),
    RecyclingCenterModel.countDocuments({ deletedAt: null }),
    RecyclingCenterModel.countDocuments({ deletedAt: null, active: true }),
  ]);
  const inUse = await findInUseIds(
    records.map((record) => new ObjectId(record._id.toString())),
    CENTER_REFERENCE_PATH,
  );
  return {
    data: records.map((record) =>
      toAdminCenterDto(record, inUse.has(record._id.toString())),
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

export async function getAdminArea(areaId: string): Promise<AdminAreaDto> {
  const id = toObjectId(areaId, areaNotFound);
  const record = await ServiceAreaModel.findOne({
    _id: id,
    deletedAt: null,
  }).lean<WithId<ServiceAreaDocument> | null>();
  if (!record) throw areaNotFound();
  return toAdminAreaDto(record, await isInUse(id, AREA_REFERENCE_PATH));
}

export async function getAdminCenter(centerId: string): Promise<AdminCenterDto> {
  const id = toObjectId(centerId, centerNotFound);
  const record = await RecyclingCenterModel.findOne({
    _id: id,
    deletedAt: null,
  }).lean<WithId<RecyclingCenterDocument> | null>();
  if (!record) throw centerNotFound();
  return toAdminCenterDto(record, await isInUse(id, CENTER_REFERENCE_PATH));
}

export async function createAdminArea(
  data: AdminAreaCreateInput,
): Promise<AdminAreaDto> {
  await assertAreaAvailable(data.name, data.city);
  try {
    const created = await ServiceAreaModel.create({
      name: data.name,
      city: data.city,
      description: data.description,
      active: data.active ?? true,
      deletedAt: null,
    });
    return getAdminArea(created._id.toString());
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError(
        409,
        "CONFLICT",
        "A service area with that name already exists in this city.",
      );
    }
    throw error;
  }
}

export async function createAdminCenter(
  data: AdminCenterCreateInput,
): Promise<AdminCenterDto> {
  await assertCenterAvailable(data.name);
  try {
    const created = await RecyclingCenterModel.create({
      name: data.name,
      address: data.address,
      description: data.description,
      active: data.active ?? true,
      deletedAt: null,
    });
    return getAdminCenter(created._id.toString());
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError(
        409,
        "CONFLICT",
        "A recycling center with that name already exists.",
      );
    }
    throw error;
  }
}

export async function updateAdminArea(
  areaId: string,
  data: AdminAreaUpdateInput,
): Promise<AdminAreaDto> {
  const id = toObjectId(areaId, areaNotFound);
  const existing = await ServiceAreaModel.findOne({
    _id: id,
    deletedAt: null,
  }).lean<WithId<ServiceAreaDocument> | null>();
  if (!existing) throw areaNotFound();

  const updates: Record<string, unknown> = {};
  if (data.name !== undefined) updates.name = data.name;
  if (data.city !== undefined) updates.city = data.city;
  if (data.description !== undefined) updates.description = data.description;
  if (data.active !== undefined) updates.active = data.active;
  if (Object.keys(updates).length === 0) return getAdminArea(areaId);

  if (data.name !== undefined || data.city !== undefined) {
    await assertAreaAvailable(
      data.name ?? existing.name,
      data.city ?? existing.city,
      id,
    );
  }
  try {
    const updated = await ServiceAreaModel.findOneAndUpdate(
      { _id: id, deletedAt: null },
      { $set: updates },
      { returnDocument: "after", runValidators: true },
    ).lean<WithId<ServiceAreaDocument> | null>();
    if (!updated) throw areaNotFound();
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError(
        409,
        "CONFLICT",
        "A service area with that name already exists in this city.",
      );
    }
    throw error;
  }
  return getAdminArea(areaId);
}

export async function updateAdminCenter(
  centerId: string,
  data: AdminCenterUpdateInput,
): Promise<AdminCenterDto> {
  const id = toObjectId(centerId, centerNotFound);
  const existing = await RecyclingCenterModel.findOne({
    _id: id,
    deletedAt: null,
  }).lean<WithId<RecyclingCenterDocument> | null>();
  if (!existing) throw centerNotFound();

  const updates: Record<string, unknown> = {};
  if (data.name !== undefined) updates.name = data.name;
  if (data.address !== undefined) updates.address = data.address;
  if (data.description !== undefined) updates.description = data.description;
  if (data.active !== undefined) updates.active = data.active;
  if (Object.keys(updates).length === 0) return getAdminCenter(centerId);

  if (data.name !== undefined) {
    await assertCenterAvailable(data.name, id);
  }
  try {
    const updated = await RecyclingCenterModel.findOneAndUpdate(
      { _id: id, deletedAt: null },
      { $set: updates },
      { returnDocument: "after", runValidators: true },
    ).lean<WithId<RecyclingCenterDocument> | null>();
    if (!updated) throw centerNotFound();
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError(
        409,
        "CONFLICT",
        "A recycling center with that name already exists.",
      );
    }
    throw error;
  }
  return getAdminCenter(centerId);
}

/** Soft-deletes an unused area; referenced areas must be deactivated instead. */
export async function deleteAdminArea(
  areaId: string,
): Promise<{ id: string; deleted: true }> {
  const id = toObjectId(areaId, areaNotFound);
  const idText = id.toString();
  const existing = await ServiceAreaModel.findOne({
    _id: id,
    deletedAt: null,
  })
    .select({ _id: 1 })
    .lean<{ _id: ObjectId } | null>();
  if (!existing) throw areaNotFound();
  if (await isInUse(id, AREA_REFERENCE_PATH)) {
    throw new AppError(
      409,
      "AREA_IN_USE",
      "This service area is used in collection records. Deactivate it instead of deleting.",
    );
  }
  const updated = await ServiceAreaModel.findOneAndUpdate(
    { _id: id, deletedAt: null },
    { $set: { deletedAt: new Date(), active: false } },
    { returnDocument: "after" },
  ).lean<WithId<ServiceAreaDocument> | null>();
  if (!updated) throw areaNotFound();
  return { id: idText, deleted: true };
}

/** Soft-deletes an unused center; referenced centers must be deactivated instead. */
export async function deleteAdminCenter(
  centerId: string,
): Promise<{ id: string; deleted: true }> {
  const id = toObjectId(centerId, centerNotFound);
  const idText = id.toString();
  const existing = await RecyclingCenterModel.findOne({
    _id: id,
    deletedAt: null,
  })
    .select({ _id: 1 })
    .lean<{ _id: ObjectId } | null>();
  if (!existing) throw centerNotFound();
  if (await isInUse(id, CENTER_REFERENCE_PATH)) {
    throw new AppError(
      409,
      "CENTER_IN_USE",
      "This recycling center is used in collection records. Deactivate it instead of deleting.",
    );
  }
  const updated = await RecyclingCenterModel.findOneAndUpdate(
    { _id: id, deletedAt: null },
    { $set: { deletedAt: new Date(), active: false } },
    { returnDocument: "after" },
  ).lean<WithId<RecyclingCenterDocument> | null>();
  if (!updated) throw centerNotFound();
  return { id: idText, deleted: true };
}
