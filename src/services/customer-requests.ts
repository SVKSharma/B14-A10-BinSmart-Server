import { Types } from "mongoose";
import { z } from "zod";
import { getDatabase } from "../config/database.js";
import { normalizePhone } from "../lib/auth-policy.js";
import {
  dhakaYear,
  isDhakaDateTodayOrLater,
  isValidDateOnly,
} from "../lib/dhaka-date.js";
import { AppError, type ErrorField } from "../lib/errors.js";
import {
  calculateLineFeePoisha,
  REQUEST_MAX_GRAMS,
  REQUEST_MIN_GRAMS,
} from "../lib/request-pricing.js";
import {
  formatRequestNumber,
  requestCounterKey,
} from "../lib/request-number.js";
import type { MeResponse } from "./auth-users.js";
import { authUserCollection } from "./auth-users.js";
import { notifyRequestEvent } from "./notifications.js";
import {
  attachUpload,
  findOwnedUpload,
  markUploadOrphaned,
  type UploadRecord,
} from "./uploads.js";
import { nextCounterValue } from "../models/counter.js";
import {
  CollectionRequestModel,
  PICKUP_TIME_SLOTS,
  REQUEST_ADDRESS_MAX,
  REQUEST_ADDRESS_MIN,
  REQUEST_CANCEL_REASON_MAX,
  REQUEST_INSTRUCTIONS_MAX,
  REQUEST_ITEM_DESCRIPTION_MAX,
  REQUEST_MAX_ITEMS,
  REQUEST_STATUSES,
  type CollectionRequestDocument,
  type ImageRef,
  type PaymentStatus,
  type PickupTimeSlot,
  type RequestActorRole,
  type RequestItemDocument,
  type RequestStatus,
} from "../models/collection-request.js";
import {
  ServiceAreaModel,
  type ServiceAreaDocument,
} from "../models/service-area.js";
import {
  WasteCategoryModel,
  type WasteCategoryDocument,
} from "../models/waste-category.js";

export const CUSTOMER_REQUESTS_DEFAULT_LIMIT = 10;
export const CUSTOMER_REQUESTS_MAX_LIMIT = 50;
export const CUSTOMER_REQUESTS_SEARCH_MAX = 100;

/** Customer cancellation may happen only before collection starts. */
export const CANCELLABLE_REQUEST_STATUSES: readonly RequestStatus[] = [
  "REQUESTED",
  "APPROVED",
  "SCHEDULED",
];

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

type WithId<T> = T & { _id: Types.ObjectId };

export function escapeRequestSearch(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function optionalTextSchema(max: number, label: string) {
  return z
    .string({ error: `${label} must be text.` })
    .trim()
    .max(max, `${label} must be ${max} characters or fewer.`)
    .nullable()
    .optional()
    .transform((value) =>
      value === null || value === undefined || value.length === 0
        ? undefined
        : value,
    );
}

const requestItemInputSchema = z.strictObject({
  categoryId: z
    .string({ error: "Category is required." })
    .regex(OBJECT_ID_PATTERN, "Invalid category identifier."),
  estimatedGrams: z
    .number({ error: "Estimated weight is required." })
    .int("Estimated weight must be a whole number of grams.")
    .min(
      REQUEST_MIN_GRAMS,
      `Estimated weight must be at least ${REQUEST_MIN_GRAMS} gram.`,
    )
    .max(
      REQUEST_MAX_GRAMS,
      `Estimated weight cannot exceed ${REQUEST_MAX_GRAMS} grams.`,
    ),
  description: optionalTextSchema(
    REQUEST_ITEM_DESCRIPTION_MAX,
    "Item description",
  ),
  wasteImageUploadId: z
    .string({ error: "Invalid image identifier." })
    .regex(OBJECT_ID_PATTERN, "Invalid image identifier.")
    .nullable()
    .optional()
    .transform((value) => value ?? undefined),
});

const preferredDateSchema = z
  .string({ error: "Preferred pickup date is required." })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Preferred date must be a YYYY-MM-DD date.")
  .refine(
    (value) => isValidDateOnly(value),
    "Preferred date is not a valid calendar date.",
  )
  .refine(
    (value) => isDhakaDateTodayOrLater(value),
    "Preferred date must be today or later.",
  );

/**
 * Strict create payload. Prices, fees, request number, customer identity,
 * status, payment status and operator assignment are never accepted from the
 * client; any extra field is rejected.
 */
export const customerRequestCreateSchema = z
  .strictObject({
    items: z
      .array(requestItemInputSchema, { error: "Items must be a list." })
      .min(1, "Select at least one waste category.")
      .max(
        REQUEST_MAX_ITEMS,
        `A request can include at most ${REQUEST_MAX_ITEMS} categories.`,
      ),
    serviceAreaId: z
      .string({ error: "Service area is required." })
      .regex(OBJECT_ID_PATTERN, "Invalid service area identifier."),
    addressLine: z
      .string({ error: "Pickup address is required." })
      .trim()
      .min(
        REQUEST_ADDRESS_MIN,
        `Pickup address must be at least ${REQUEST_ADDRESS_MIN} characters.`,
      )
      .max(
        REQUEST_ADDRESS_MAX,
        `Pickup address must be ${REQUEST_ADDRESS_MAX} characters or fewer.`,
      ),
    preferredDate: preferredDateSchema,
    preferredTimeSlot: z.enum(PICKUP_TIME_SLOTS, {
      error: "Choose a valid pickup time slot.",
    }),
    instructions: optionalTextSchema(
      REQUEST_INSTRUCTIONS_MAX,
      "Pickup instructions",
    ),
  })
  .superRefine((value, ctx) => {
    const seenCategories = new Set<string>();
    const seenUploads = new Set<string>();
    value.items.forEach((item, index) => {
      const categoryKey = item.categoryId.toLowerCase();
      if (seenCategories.has(categoryKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["items", index, "categoryId"],
          message: "Each category can only be selected once.",
        });
      } else {
        seenCategories.add(categoryKey);
      }
      if (item.wasteImageUploadId) {
        const uploadKey = item.wasteImageUploadId.toLowerCase();
        if (seenUploads.has(uploadKey)) {
          ctx.addIssue({
            code: "custom",
            path: ["items", index, "wasteImageUploadId"],
            message: "The same image cannot be used more than once.",
          });
        } else {
          seenUploads.add(uploadKey);
        }
      }
    });
  });

export const customerRequestCancelSchema = z.strictObject({
  reason: z
    .string({ error: "Cancellation reason is required." })
    .trim()
    .min(1, "Cancellation reason is required.")
    .max(
      REQUEST_CANCEL_REASON_MAX,
      `Cancellation reason must be ${REQUEST_CANCEL_REASON_MAX} characters or fewer.`,
    ),
});

export const CUSTOMER_REQUEST_SORT_FIELDS = [
  "createdAt",
  "preferredDate",
] as const;

export const customerRequestListQuerySchema = z.strictObject({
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
      CUSTOMER_REQUESTS_MAX_LIMIT,
      `Limit cannot be more than ${CUSTOMER_REQUESTS_MAX_LIMIT}.`,
    )
    .default(CUSTOMER_REQUESTS_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      CUSTOMER_REQUESTS_SEARCH_MAX,
      `Search must be ${CUSTOMER_REQUESTS_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  status: z
    .enum(REQUEST_STATUSES, { error: "Unsupported request status." })
    .optional(),
  sortBy: z
    .enum(CUSTOMER_REQUEST_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

export type CustomerRequestCreateInput = z.infer<
  typeof customerRequestCreateSchema
>;
export type CustomerRequestCancelInput = z.infer<
  typeof customerRequestCancelSchema
>;
export type CustomerRequestListQuery = z.infer<
  typeof customerRequestListQuerySchema
>;

export interface CustomerRequestImageDto {
  url: string;
  publicId: string;
}

export interface CustomerRequestOperatorDto {
  name: string;
  phone: string | null;
  image: string | null;
}

export interface CustomerRequestItemDto {
  id: string;
  category: {
    id: string;
    name: string;
    slug: string;
    image: CustomerRequestImageDto;
  };
  unitPricePoishaPerKg: number;
  estimatedGrams: number;
  /** Derived from the saved unit price and estimated grams (line-rounded). */
  estimatedLineFeePoisha: number;
  description: string | null;
  wasteImage: CustomerRequestImageDto | null;
  actualGrams: number | null;
  recyclableGrams: number | null;
  nonRecyclableGrams: number | null;
  processingStatus: "PENDING" | "PROCESSED";
  recyclingCenter: { name: string; address: string } | null;
  processingNotes: string | null;
  processedAt: string | null;
}

export interface CustomerRequestCancellationDto {
  byRole: RequestActorRole;
  reason: string | null;
  at: string;
}

export interface CustomerRequestTimelineDto {
  type: string;
  at: string;
  byRole: RequestActorRole | null;
  message: string | null;
}

export interface CustomerRequestCollectionDto {
  proofImage: CustomerRequestImageDto | null;
  notes: string | null;
  collectedAt: string | null;
}

export interface CustomerRequestScheduleDto {
  pickupDate: string;
  timeSlot: PickupTimeSlot;
  scheduledAt: string;
  updatedAt: string;
}

/** Full customer-safe detail. Internal actor ids and raw upload internals are omitted. */
export interface CustomerRequestDetailDto {
  id: string;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  customerSnapshot: { name: string; email: string; phone: string };
  serviceArea: { name: string; city: string };
  pickup: {
    addressLine: string;
    preferredDate: string;
    preferredTimeSlot: PickupTimeSlot;
    instructions: string | null;
  };
  items: CustomerRequestItemDto[];
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  operator: CustomerRequestOperatorDto | null;
  schedule: CustomerRequestScheduleDto | null;
  collection: CustomerRequestCollectionDto | null;
  rejectionReason: string | null;
  rejectedAt: string | null;
  cancellation: CustomerRequestCancellationDto | null;
  paidAt: string | null;
  completedAt: string | null;
  timeline: CustomerRequestTimelineDto[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomerRequestSummaryDto {
  id: string;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  itemCount: number;
  totalEstimatedGrams: number;
  preferredDate: string;
  preferredTimeSlot: PickupTimeSlot;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerRequestListMeta {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface CustomerRequestListResult {
  data: CustomerRequestSummaryDto[];
  meta: CustomerRequestListMeta;
}

interface OperatorInfo {
  id: string;
  name: string;
  phone: string | null;
  image: string | null;
}

function toIsoRequired(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoRequired(value);
}

function toImageDto(ref: ImageRef | null | undefined): CustomerRequestImageDto | null {
  if (!ref) return null;
  return { url: ref.url, publicId: ref.publicId };
}

function validationError(fields: ErrorField[]): AppError {
  return new AppError(422, "VALIDATION_ERROR", "Validation failed", fields);
}

function requestNotFound(): AppError {
  return new AppError(
    404,
    "REQUEST_NOT_FOUND",
    "That collection request could not be found.",
  );
}

function requestNotCancellable(): AppError {
  return new AppError(
    409,
    "REQUEST_NOT_CANCELLABLE",
    "This request can no longer be cancelled.",
  );
}

function uploadError(
  index: number,
  statusCode: number,
  code: string,
  message: string,
): AppError {
  return new AppError(statusCode, code, message, [
    { path: `items.${index}.wasteImageUploadId`, message },
  ]);
}

function assertCompleteCustomer(customer: MeResponse): string {
  if (customer.role !== "customer") {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Only customers can use collection request actions.",
    );
  }
  if (!customer.onboardingComplete || !customer.phone) {
    throw new AppError(
      403,
      "PROFILE_INCOMPLETE",
      "Complete your phone number to continue.",
    );
  }
  return customer.phone;
}

async function resolveOperator(
  operatorId: Types.ObjectId | null | undefined,
): Promise<OperatorInfo | null> {
  if (!operatorId) return null;
  const user = await authUserCollection(getDatabase()).findOne(
    { _id: operatorId },
    { projection: { name: 1, phone: 1, image: 1 } },
  );
  if (!user) return null;
  return {
    id: user._id.toString(),
    name: user.name,
    phone: normalizePhone(user.phone),
    image: user.image ?? null,
  };
}

async function listActiveAdminIds(): Promise<string[]> {
  const rows = await getDatabase()
    .collection("user")
    .find(
      { role: "admin", disabledAt: null },
      { projection: { _id: 1 } },
    )
    .toArray();
  return rows.map((row) => String(row._id));
}

function mapItem(item: RequestItemDocument): CustomerRequestItemDto {
  return {
    id: item._id.toString(),
    category: {
      id: item.category.toString(),
      name: item.categorySnapshot.name,
      slug: item.categorySnapshot.slug,
      image: {
        url: item.categorySnapshot.image.url,
        publicId: item.categorySnapshot.image.publicId,
      },
    },
    unitPricePoishaPerKg: item.unitPricePoishaPerKg,
    estimatedGrams: item.estimatedGrams,
    estimatedLineFeePoisha: calculateLineFeePoisha(
      item.estimatedGrams,
      item.unitPricePoishaPerKg,
    ),
    description: item.description ?? null,
    wasteImage: toImageDto(item.wasteImage),
    actualGrams: item.actualGrams ?? null,
    recyclableGrams: item.recyclableGrams ?? null,
    nonRecyclableGrams: item.nonRecyclableGrams ?? null,
    processingStatus: item.processingStatus,
    recyclingCenter: item.recyclingCenter
      ? {
          name: item.recyclingCenter.name,
          address: item.recyclingCenter.address,
        }
      : null,
    processingNotes: item.processingNotes ?? null,
    processedAt: toIso(item.processedAt),
  };
}

function toSummaryDto(
  record: WithId<CollectionRequestDocument>,
): CustomerRequestSummaryDto {
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber,
    status: record.status,
    paymentStatus: record.paymentStatus,
    estimatedFeePoisha: record.estimatedFeePoisha,
    finalFeePoisha: record.finalFeePoisha ?? null,
    itemCount: record.items.length,
    totalEstimatedGrams: record.items.reduce(
      (total, item) => total + item.estimatedGrams,
      0,
    ),
    preferredDate: record.pickup.preferredDate,
    preferredTimeSlot: record.pickup.preferredTimeSlot,
    createdAt: toIsoRequired(record.createdAt),
    updatedAt: toIsoRequired(record.updatedAt),
  };
}

function toDetailDto(
  record: WithId<CollectionRequestDocument>,
  operator: OperatorInfo | null,
): CustomerRequestDetailDto {
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber,
    status: record.status,
    paymentStatus: record.paymentStatus,
    customerSnapshot: {
      name: record.customerSnapshot.name,
      email: record.customerSnapshot.email,
      phone: record.customerSnapshot.phone,
    },
    serviceArea: {
      name: record.serviceArea.name,
      city: record.serviceArea.city,
    },
    pickup: {
      addressLine: record.pickup.addressLine,
      preferredDate: record.pickup.preferredDate,
      preferredTimeSlot: record.pickup.preferredTimeSlot,
      instructions: record.pickup.instructions ?? null,
    },
    items: record.items.map(mapItem),
    estimatedFeePoisha: record.estimatedFeePoisha,
    finalFeePoisha: record.finalFeePoisha ?? null,
    operator: operator
      ? {
          name: operator.name,
          phone: operator.phone,
          image: operator.image,
        }
      : null,
    schedule: record.schedule
      ? {
          pickupDate: record.schedule.pickupDate,
          timeSlot: record.schedule.timeSlot,
          scheduledAt: toIsoRequired(record.schedule.scheduledAt),
          updatedAt: toIsoRequired(record.schedule.updatedAt),
        }
      : null,
    collection: record.collection
      ? {
          proofImage: toImageDto(record.collection.proofImage),
          notes: record.collection.notes ?? null,
          collectedAt: toIso(record.collection.collectedAt),
        }
      : null,
    rejectionReason: record.rejectionReason ?? null,
    rejectedAt: toIso(record.rejectedAt),
    cancellation: record.cancellation
      ? {
          byRole: record.cancellation.byRole,
          reason: record.cancellation.reason ?? null,
          at: toIsoRequired(record.cancellation.at),
        }
      : null,
    paidAt: toIso(record.paidAt),
    completedAt: toIso(record.completedAt),
    timeline: (record.timeline ?? []).map((entry) => ({
      type: entry.type,
      at: toIsoRequired(entry.at),
      byRole: entry.byRole ?? null,
      message: entry.message ?? null,
    })),
    createdAt: toIsoRequired(record.createdAt),
    updatedAt: toIsoRequired(record.updatedAt),
  };
}

async function findOwnedRequestRecord(
  customerId: string,
  requestId: string,
): Promise<WithId<CollectionRequestDocument> | null> {
  if (
    !OBJECT_ID_PATTERN.test(customerId) ||
    !OBJECT_ID_PATTERN.test(requestId)
  ) {
    return null;
  }
  return CollectionRequestModel.findOne({
    _id: new Types.ObjectId(requestId),
    customer: new Types.ObjectId(customerId),
  }).lean<WithId<CollectionRequestDocument> | null>();
}

/**
 * Creates a request for the authenticated customer. Categories, unit prices
 * and fee are resolved on the server; snapshots keep the request readable
 * after catalog edits. Optional item images must be owned `waste` uploads and
 * are attached to their new item id. If anything fails before insert, any
 * uploads attached during this attempt are marked orphaned.
 */
export async function createCustomerRequest(params: {
  customer: MeResponse;
  data: CustomerRequestCreateInput;
}): Promise<CustomerRequestDetailDto> {
  const { customer, data } = params;
  const customerPhone = assertCompleteCustomer(customer);
  const customerId = customer.id;
  const customerObjectId = new Types.ObjectId(customerId);

  const categoryObjectIds = data.items.map(
    (item) => new Types.ObjectId(item.categoryId),
  );
  const categories = await WasteCategoryModel.find({
    _id: { $in: categoryObjectIds },
    active: true,
    deletedAt: null,
  }).lean<WithId<WasteCategoryDocument>[]>();
  const categoriesById = new Map(
    categories.map((category) => [category._id.toString(), category]),
  );

  const itemErrors: ErrorField[] = [];
  data.items.forEach((item, index) => {
    if (!categoriesById.has(item.categoryId.toLowerCase())) {
      itemErrors.push({
        path: `items.${index}.categoryId`,
        message: "That waste category is not available.",
      });
    }
  });
  if (itemErrors.length > 0) throw validationError(itemErrors);

  const area = await ServiceAreaModel.findOne({
    _id: new Types.ObjectId(data.serviceAreaId),
    active: true,
    deletedAt: null,
  }).lean<WithId<ServiceAreaDocument> | null>();
  if (!area) {
    throw validationError([
      { path: "serviceAreaId", message: "That service area is not available." },
    ]);
  }

  // Pre-validate every optional image so a later bad upload cannot leave an
  // earlier upload claimed for a request that will not be created.
  for (let index = 0; index < data.items.length; index += 1) {
    const uploadId = data.items[index]?.wasteImageUploadId;
    if (!uploadId) continue;
    const owned = await findOwnedUpload({
      uploadId,
      ownerId: customerId,
      purposes: "waste",
    });
    if (!owned) {
      throw uploadError(
        index,
        404,
        "UPLOAD_NOT_FOUND",
        "The selected image could not be found.",
      );
    }
    if (owned.attachedTo) {
      throw uploadError(
        index,
        409,
        "UPLOAD_ALREADY_ATTACHED",
        "This image is already attached to another record.",
      );
    }
  }

  const preparedItems = data.items.map((item, index) => {
    const category = categoriesById.get(item.categoryId.toLowerCase());
    if (!category) {
      // The availability check above guarantees every category resolves.
      throw new Error("Category lookup failed after validation.");
    }
    const unitPricePoishaPerKg = category.pricePerKgPoisha;
    return {
      index,
      uploadId: item.wasteImageUploadId,
      lineFeePoisha: calculateLineFeePoisha(
        item.estimatedGrams,
        unitPricePoishaPerKg,
      ),
      doc: {
        _id: new Types.ObjectId(),
        category: category._id,
        categorySnapshot: {
          name: category.name,
          slug: category.slug,
          image: {
            url: category.image.url,
            publicId: category.image.publicId,
          },
        },
        unitPricePoishaPerKg,
        estimatedGrams: item.estimatedGrams,
        ...(item.description !== undefined
          ? { description: item.description }
          : {}),
        wasteImage: null as ImageRef | null,
        processingStatus: "PENDING" as const,
      },
    };
  });

  const attachedUploadIds: Types.ObjectId[] = [];
  let requestId: Types.ObjectId;
  let requestNumber: string;

  try {
    for (const prepared of preparedItems) {
      if (!prepared.uploadId) continue;
      let upload: UploadRecord;
      try {
        upload = await attachUpload({
          uploadId: prepared.uploadId,
          ownerId: customerId,
          purposes: "waste",
          attachedTo: {
            kind: "request-item",
            id: prepared.doc._id.toString(),
          },
        });
      } catch (error) {
        if (
          error instanceof AppError &&
          error.code === "UPLOAD_NOT_FOUND"
        ) {
          throw uploadError(
            prepared.index,
            404,
            "UPLOAD_NOT_FOUND",
            "The selected image could not be found.",
          );
        }
        if (
          error instanceof AppError &&
          error.code === "UPLOAD_ALREADY_ATTACHED"
        ) {
          throw uploadError(
            prepared.index,
            409,
            "UPLOAD_ALREADY_ATTACHED",
            "This image is already attached to another record.",
          );
        }
        throw error;
      }
      attachedUploadIds.push(upload._id);
      prepared.doc.wasteImage = { url: upload.url, publicId: upload.publicId };
    }

    const now = new Date();
    const year = dhakaYear(now);
    const sequence = await nextCounterValue(requestCounterKey(year));
    requestNumber = formatRequestNumber(year, sequence);
    requestId = new Types.ObjectId();
    const estimatedFeePoisha = preparedItems.reduce(
      (total, item) => total + item.lineFeePoisha,
      0,
    );

    await CollectionRequestModel.create({
      _id: requestId,
      requestNumber,
      customer: customerObjectId,
      customerSnapshot: {
        name: customer.name,
        email: customer.email.trim().toLowerCase(),
        phone: customerPhone,
      },
      serviceArea: { id: area._id, name: area.name, city: area.city },
      pickup: {
        addressLine: data.addressLine,
        preferredDate: data.preferredDate,
        preferredTimeSlot: data.preferredTimeSlot,
        ...(data.instructions !== undefined
          ? { instructions: data.instructions }
          : {}),
      },
      items: preparedItems.map((item) => item.doc),
      status: "REQUESTED",
      paymentStatus: "UNPAID",
      estimatedFeePoisha,
      timeline: [
        {
          type: "CREATED",
          at: now,
          byRole: "customer",
          byUser: customerObjectId,
          message: "Request submitted.",
        },
      ],
    });
  } catch (error) {
    if (attachedUploadIds.length > 0) {
      await Promise.all(
        attachedUploadIds.map((uploadId) =>
          markUploadOrphaned(uploadId, "request-create-failed"),
        ),
      );
    }
    throw error;
  }

  const record = await CollectionRequestModel.findById(requestId).lean<
    WithId<CollectionRequestDocument> | null
  >();
  if (!record) {
    throw new Error("Created collection request could not be reloaded.");
  }

  const adminIds = await listActiveAdminIds();
  await notifyRequestEvent("REQUEST_CREATED", {
    requestId: requestId.toString(),
    requestNumber,
    customer: { id: customerId, name: customer.name },
    adminIds,
    actorId: customerId,
    actorRole: "customer",
  });

  return toDetailDto(record, null);
}

/** Customer-owned requests only, newest first unless sorted otherwise. */
export async function listCustomerRequests(params: {
  customerId: string;
  query: CustomerRequestListQuery;
}): Promise<CustomerRequestListResult> {
  const { customerId, query } = params;
  const filter: Record<string, unknown> = {
    customer: new Types.ObjectId(customerId),
  };
  if (query.status) filter.status = query.status;
  if (query.q && query.q.length > 0) {
    filter.requestNumber = new RegExp(escapeRequestSearch(query.q), "i");
  }

  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sortPath =
    query.sortBy === "preferredDate" ? "pickup.preferredDate" : "createdAt";
  const sort: Record<string, 1 | -1> = {
    [sortPath]: direction,
    _id: direction,
  };
  const skip = (query.page - 1) * query.limit;

  const [records, total] = await Promise.all([
    CollectionRequestModel.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(query.limit)
      .lean<WithId<CollectionRequestDocument>[]>(),
    CollectionRequestModel.countDocuments(filter),
  ]);

  return {
    data: records.map(toSummaryDto),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

/** One own request; malformed, unknown and other customers' ids all 404. */
export async function getCustomerRequest(params: {
  customerId: string;
  requestId: string;
}): Promise<CustomerRequestDetailDto> {
  const record = await findOwnedRequestRecord(
    params.customerId,
    params.requestId,
  );
  if (!record) throw requestNotFound();
  const operator = await resolveOperator(record.operator);
  return toDetailDto(record, operator);
}

/**
 * Cancels an own request in `REQUESTED`, `APPROVED` or `SCHEDULED` with a
 * required reason. The transition is one conditional single-document update
 * that changes status, stores the cancellation snapshot and appends the
 * timeline event atomically. A lost race returns 409 without side effects;
 * notifications are written after the update commits.
 */
export async function cancelCustomerRequest(params: {
  customer: MeResponse;
  requestId: string;
  data: CustomerRequestCancelInput;
}): Promise<CustomerRequestDetailDto> {
  const { customer, requestId, data } = params;
  assertCompleteCustomer(customer);
  if (
    !OBJECT_ID_PATTERN.test(customer.id) ||
    !OBJECT_ID_PATTERN.test(requestId)
  ) {
    throw requestNotFound();
  }

  const customerObjectId = new Types.ObjectId(customer.id);
  const requestObjectId = new Types.ObjectId(requestId);
  const now = new Date();

  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestObjectId,
      customer: customerObjectId,
      status: { $in: CANCELLABLE_REQUEST_STATUSES },
    },
    {
      $set: {
        status: "CANCELLED",
        cancellation: {
          byRole: "customer",
          byUser: customerObjectId,
          reason: data.reason,
          at: now,
        },
      },
      $push: {
        timeline: {
          type: "CANCELLED",
          at: now,
          byRole: "customer",
          byUser: customerObjectId,
          message: "Cancelled by customer.",
          meta: { reason: data.reason },
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await CollectionRequestModel.findOne({
      _id: requestObjectId,
      customer: customerObjectId,
    })
      .select({ status: 1 })
      .lean<{ _id: Types.ObjectId; status: RequestStatus } | null>();
    if (!existing) throw requestNotFound();
    throw requestNotCancellable();
  }

  const updated = await CollectionRequestModel.findById(requestObjectId).lean<
    WithId<CollectionRequestDocument> | null
  >();
  if (!updated) throw requestNotFound();
  const operator = await resolveOperator(updated.operator);

  await notifyRequestEvent("REQUEST_CANCELLED", {
    requestId,
    requestNumber: updated.requestNumber,
    customer: { id: customer.id, name: customer.name },
    operator: operator ? { id: operator.id, name: operator.name } : null,
    actorId: customer.id,
    actorRole: "customer",
    reason: data.reason,
  });

  return toDetailDto(updated, operator);
}
