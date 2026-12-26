import { ObjectId, type WithId } from "mongodb";
import { z } from "zod";
import { AppError, type ErrorField } from "../lib/errors.js";
import {
  dhakaDateAnchor,
  isDhakaDateTodayOrEarlier,
  isDhakaDateTodayOrLater,
  isValidDateOnly,
} from "../lib/dhaka-date.js";
import { formatPoishaLabel } from "../lib/money.js";
import { formatPickupScheduleLabel } from "../lib/pickup-schedule.js";
import {
  calculateFinalFeePoisha,
  calculateLineFeePoisha,
  REQUEST_MAX_GRAMS,
} from "../lib/request-pricing.js";
import type { MeResponse } from "./auth-users.js";
import { escapeRequestSearch } from "./customer-requests.js";
import { notifyRequestEvent } from "./notifications.js";
import {
  attachUpload,
  findOwnedUpload,
  markUploadOrphaned,
  markUploadOrphanedByPublicId,
} from "./uploads.js";
import {
  CollectionRequestModel,
  PICKUP_TIME_SLOTS,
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

export const OPERATOR_REQUESTS_DEFAULT_LIMIT = 10;
export const OPERATOR_REQUESTS_MAX_LIMIT = 50;
export const OPERATOR_REQUESTS_SEARCH_MAX = 100;

/** The assigned operator can schedule an APPROVED request or reschedule a SCHEDULED one. */
export const OPERATOR_SCHEDULABLE_STATUSES: readonly RequestStatus[] = [
  "APPROVED",
  "SCHEDULED",
];

/** Collection can be recorded while SCHEDULED (first save) or corrected while COLLECTED. */
export const OPERATOR_COLLECTABLE_STATUSES: readonly RequestStatus[] = [
  "SCHEDULED",
  "COLLECTED",
];

/** Confirming the final fee is possible only while the request is COLLECTED. */
export const OPERATOR_FEE_CONFIRMABLE_STATUSES: readonly RequestStatus[] = [
  "COLLECTED",
];

export const OPERATOR_COLLECTION_NOTES_MAX = 1_000;

export const OPERATOR_REQUEST_SORT_FIELDS = [
  "createdAt",
  "preferredDate",
  "updatedAt",
] as const;

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const operatorRequestListQuerySchema = z.strictObject({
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
      OPERATOR_REQUESTS_MAX_LIMIT,
      `Limit cannot be more than ${OPERATOR_REQUESTS_MAX_LIMIT}.`,
    )
    .default(OPERATOR_REQUESTS_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      OPERATOR_REQUESTS_SEARCH_MAX,
      `Search must be ${OPERATOR_REQUESTS_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  status: z
    .enum(REQUEST_STATUSES, { error: "Unsupported request status." })
    .optional(),
  sortBy: z
    .enum(OPERATOR_REQUEST_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

export const operatorRequestScheduleSchema = z.strictObject({
  pickupDate: z
    .string({ error: "Confirmed pickup date is required." })
    .trim()
    .regex(DATE_ONLY_PATTERN, "Pickup date must be a YYYY-MM-DD date.")
    .refine((value) => isValidDateOnly(value), {
      message: "Pickup date must be a real calendar date.",
    })
    .refine((value) => isDhakaDateTodayOrLater(value), {
      message: "Pickup date cannot be in the past.",
    }),
  timeSlot: z.enum(PICKUP_TIME_SLOTS, {
    error: "Choose a valid pickup time slot.",
  }),
});

export const operatorRequestCollectionItemSchema = z.strictObject({
  itemId: z
    .string({ error: "Choose a waste category item." })
    .regex(OBJECT_ID_PATTERN, "Invalid waste category item."),
  actualGrams: z
    .number({ error: "Enter the actual collected weight." })
    .int("Actual weight must be a whole number of grams.")
    .min(1, "Actual weight must be at least 1 gram.")
    .max(
      REQUEST_MAX_GRAMS,
      `Actual weight cannot exceed ${REQUEST_MAX_GRAMS} grams.`,
    ),
});

/**
 * Strict collection payload: exactly one actual weight per stored item, a
 * Dhaka today-or-earlier collection date, optional notes and optional proof
 * upload id (`null` removes an existing proof on correction, omitted keeps
 * it). Arbitrary totals, unit prices or unknown fields are rejected.
 */
export const operatorRequestCollectionSchema = z.strictObject({
  items: z
    .array(operatorRequestCollectionItemSchema, {
      error: "Enter actual weights for every waste category.",
    })
    .min(1, "Enter actual weights for every waste category.")
    .max(
      REQUEST_MAX_ITEMS,
      `A collection cannot have more than ${REQUEST_MAX_ITEMS} items.`,
    ),
  collectedDate: z
    .string({ error: "Collection date is required." })
    .trim()
    .regex(DATE_ONLY_PATTERN, "Collection date must be a YYYY-MM-DD date.")
    .refine((value) => isValidDateOnly(value), {
      message: "Collection date must be a real calendar date.",
    })
    .refine((value) => isDhakaDateTodayOrEarlier(value), {
      message: "Collection date cannot be in the future.",
    }),
  notes: z
    .string({ error: "Collection notes must be text." })
    .trim()
    .max(
      OPERATOR_COLLECTION_NOTES_MAX,
      `Collection notes must be ${OPERATOR_COLLECTION_NOTES_MAX} characters or fewer.`,
    )
    .nullable()
    .optional(),
  proofImageUploadId: z
    .string({ error: "Invalid proof image." })
    .regex(OBJECT_ID_PATTERN, "Invalid proof image.")
    .nullable()
    .optional(),
});

/** Confirm-final-fee requests carry no body fields; unknown keys are rejected. */
export const operatorRequestConfirmFeeSchema = z.strictObject({});

export type OperatorRequestListQuery = z.infer<
  typeof operatorRequestListQuerySchema
>;
export type OperatorRequestScheduleInput = z.infer<
  typeof operatorRequestScheduleSchema
>;
export type OperatorRequestCollectionInput = z.infer<
  typeof operatorRequestCollectionSchema
>;

export interface OperatorRequestImageDto {
  url: string;
  publicId: string;
}

export interface OperatorRequestCustomerDto {
  id: string;
  name: string;
  email: string;
  phone: string;
}

export interface OperatorRequestServiceAreaDto {
  id: string;
  name: string;
  city: string;
}

export interface OperatorRequestScheduleDto {
  pickupDate: string;
  timeSlot: PickupTimeSlot;
  scheduledAt: string;
  updatedAt: string;
}

export interface OperatorRequestCategoryDto {
  name: string;
  slug: string;
  estimatedGrams: number;
}

export interface OperatorRequestItemDto {
  id: string;
  category: {
    id: string;
    name: string;
    slug: string;
    image: OperatorRequestImageDto;
  };
  unitPricePoishaPerKg: number;
  estimatedGrams: number;
  estimatedLineFeePoisha: number;
  /** Actual weight × saved unit price (half-up line fee), null before collection. */
  actualLineFeePoisha: number | null;
  description: string | null;
  wasteImage: OperatorRequestImageDto | null;
  actualGrams: number | null;
  recyclableGrams: number | null;
  nonRecyclableGrams: number | null;
  processingStatus: "PENDING" | "PROCESSED";
  recyclingCenter: { name: string; address: string } | null;
  processingNotes: string | null;
  processedAt: string | null;
}

export interface OperatorRequestCollectionDto {
  proofImage: OperatorRequestImageDto | null;
  notes: string | null;
  collectedAt: string | null;
}

export interface OperatorRequestCancellationDto {
  byRole: RequestActorRole;
  reason: string | null;
  at: string;
}

export interface OperatorRequestTimelineDto {
  type: string;
  at: string;
  byRole: RequestActorRole | null;
  message: string | null;
}

/** List row for the operator's assigned requests. */
export interface OperatorRequestSummaryDto {
  id: string;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  customer: OperatorRequestCustomerDto;
  serviceArea: OperatorRequestServiceAreaDto;
  pickup: {
    addressLine: string;
    preferredDate: string;
    preferredTimeSlot: PickupTimeSlot;
  };
  categories: OperatorRequestCategoryDto[];
  itemCount: number;
  totalEstimatedGrams: number;
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  schedule: OperatorRequestScheduleDto | null;
  assignedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Full detail for one request assigned to the signed-in operator. */
export interface OperatorRequestDetailDto {
  id: string;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  customer: OperatorRequestCustomerDto;
  serviceArea: OperatorRequestServiceAreaDto;
  pickup: {
    addressLine: string;
    preferredDate: string;
    preferredTimeSlot: PickupTimeSlot;
    instructions: string | null;
  };
  items: OperatorRequestItemDto[];
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  schedule: OperatorRequestScheduleDto | null;
  assignedAt: string | null;
  collection: OperatorRequestCollectionDto | null;
  cancellation: OperatorRequestCancellationDto | null;
  paidAt: string | null;
  completedAt: string | null;
  timeline: OperatorRequestTimelineDto[];
  createdAt: string;
  updatedAt: string;
}

export interface OperatorRequestListResult {
  data: OperatorRequestSummaryDto[];
  meta: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
}

function toIsoRequired(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoRequired(value);
}

function toImageDto(
  ref: ImageRef | null | undefined,
): OperatorRequestImageDto | null {
  if (!ref) return null;
  return { url: ref.url, publicId: ref.publicId };
}

function validationError(fields: ErrorField[]): AppError {
  return new AppError(422, "VALIDATION_ERROR", "Validation failed", fields);
}

export function requestNotFound(): AppError {
  return new AppError(
    404,
    "REQUEST_NOT_FOUND",
    "That collection request could not be found.",
  );
}

function requestNotSchedulable(
  message = "This request can no longer be scheduled.",
): AppError {
  return new AppError(409, "REQUEST_NOT_SCHEDULABLE", message);
}

export function parseRequestId(requestId: string): ObjectId | null {
  if (!OBJECT_ID_PATTERN.test(requestId)) return null;
  try {
    return new ObjectId(requestId);
  } catch {
    return null;
  }
}

function requestNotCollectable(
  message = "Collection can only be recorded for scheduled or collected requests.",
): AppError {
  return new AppError(409, "REQUEST_NOT_COLLECTABLE", message);
}

function requestNotConfirmable(
  message = "The final fee can only be confirmed after collection is recorded.",
): AppError {
  return new AppError(409, "REQUEST_NOT_CONFIRMABLE", message);
}

function uploadFieldError(
  statusCode: number,
  code: string,
  message: string,
): AppError {
  return new AppError(statusCode, code, message, [
    { path: "proofImageUploadId", message },
  ]);
}

function toScheduleDto(
  schedule: WithId<CollectionRequestDocument>["schedule"],
): OperatorRequestScheduleDto | null {
  if (!schedule) return null;
  return {
    pickupDate: schedule.pickupDate,
    timeSlot: schedule.timeSlot,
    scheduledAt: toIsoRequired(schedule.scheduledAt),
    updatedAt: toIsoRequired(schedule.updatedAt),
  };
}

function toCustomerDto(
  record: Pick<WithId<CollectionRequestDocument>, "customer" | "customerSnapshot">,
): OperatorRequestCustomerDto {
  return {
    id: record.customer.toString(),
    name: record.customerSnapshot.name,
    email: record.customerSnapshot.email,
    phone: record.customerSnapshot.phone,
  };
}

function toServiceAreaDto(
  record: Pick<WithId<CollectionRequestDocument>, "serviceArea">,
): OperatorRequestServiceAreaDto {
  return {
    id: record.serviceArea.id.toString(),
    name: record.serviceArea.name,
    city: record.serviceArea.city,
  };
}

function mapItem(item: RequestItemDocument): OperatorRequestItemDto {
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
    actualLineFeePoisha:
      item.actualGrams === null || item.actualGrams === undefined
        ? null
        : calculateLineFeePoisha(
            item.actualGrams,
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
): OperatorRequestSummaryDto {
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber,
    status: record.status,
    paymentStatus: record.paymentStatus,
    customer: toCustomerDto(record),
    serviceArea: toServiceAreaDto(record),
    pickup: {
      addressLine: record.pickup.addressLine,
      preferredDate: record.pickup.preferredDate,
      preferredTimeSlot: record.pickup.preferredTimeSlot,
    },
    categories: record.items.map((item) => ({
      name: item.categorySnapshot.name,
      slug: item.categorySnapshot.slug,
      estimatedGrams: item.estimatedGrams,
    })),
    itemCount: record.items.length,
    totalEstimatedGrams: record.items.reduce(
      (total, item) => total + item.estimatedGrams,
      0,
    ),
    estimatedFeePoisha: record.estimatedFeePoisha,
    finalFeePoisha: record.finalFeePoisha ?? null,
    schedule: toScheduleDto(record.schedule),
    assignedAt: toIso(record.assignedAt),
    createdAt: toIsoRequired(record.createdAt),
    updatedAt: toIsoRequired(record.updatedAt),
  };
}

export function toDetailDto(
  record: WithId<CollectionRequestDocument>,
): OperatorRequestDetailDto {
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber,
    status: record.status,
    paymentStatus: record.paymentStatus,
    customer: toCustomerDto(record),
    serviceArea: toServiceAreaDto(record),
    pickup: {
      addressLine: record.pickup.addressLine,
      preferredDate: record.pickup.preferredDate,
      preferredTimeSlot: record.pickup.preferredTimeSlot,
      instructions: record.pickup.instructions ?? null,
    },
    items: record.items.map(mapItem),
    estimatedFeePoisha: record.estimatedFeePoisha,
    finalFeePoisha: record.finalFeePoisha ?? null,
    schedule: toScheduleDto(record.schedule),
    assignedAt: toIso(record.assignedAt),
    collection: record.collection
      ? {
          proofImage: toImageDto(record.collection.proofImage),
          notes: record.collection.notes ?? null,
          collectedAt: toIso(record.collection.collectedAt),
        }
      : null,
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

export async function findOwnedRequestRecord(
  operatorId: string,
  requestId: string,
): Promise<WithId<CollectionRequestDocument> | null> {
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId || !OBJECT_ID_PATTERN.test(operatorId)) return null;
  return CollectionRequestModel.findOne({
    _id: requestObjectId,
    operator: new ObjectId(operatorId),
  }).lean<WithId<CollectionRequestDocument> | null>();
}

/**
 * Lists only the requests assigned to the signed-in operator. Filters and
 * pagination run on the server; `operator` is always pinned to the caller so
 * another operator's (or an unassigned) request can never appear.
 */
export async function listOperatorRequests(
  operatorId: string,
  query: OperatorRequestListQuery,
): Promise<OperatorRequestListResult> {
  if (!OBJECT_ID_PATTERN.test(operatorId)) {
    return {
      data: [],
      meta: { page: query.page, limit: query.limit, total: 0, pages: 1 },
    };
  }

  const filter: Record<string, unknown> = {
    operator: new ObjectId(operatorId),
  };
  if (query.status) filter.status = query.status;

  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRequestSearch(search), "i");
    filter.$or = [
      { requestNumber: regex },
      { "customerSnapshot.name": regex },
      { "pickup.addressLine": regex },
    ];
  }

  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sortPath =
    query.sortBy === "preferredDate" ? "pickup.preferredDate" : query.sortBy;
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

/**
 * Full detail for one assigned request. Malformed, unknown, unassigned and
 * other operators' requests all return the same 404 `REQUEST_NOT_FOUND`.
 */
export async function getOperatorRequestDetail(
  operatorId: string,
  requestId: string,
): Promise<OperatorRequestDetailDto> {
  const record = await findOwnedRequestRecord(operatorId, requestId);
  if (!record) throw requestNotFound();
  return toDetailDto(record);
}

/**
 * Confirms the pickup schedule for an assigned APPROVED request (moving it to
 * SCHEDULED) or reschedules an already SCHEDULED request. The update is
 * conditional on the observed state/schedule so concurrent writes cannot
 * silently overwrite each other; the customer is notified after commit.
 */
export async function scheduleOperatorRequest(params: {
  operator: MeResponse;
  requestId: string;
  data: OperatorRequestScheduleInput;
}): Promise<OperatorRequestDetailDto> {
  const { operator, requestId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const current = await findOwnedRequestRecord(operator.id, requestId);
  if (!current) throw requestNotFound();

  if (
    !(OPERATOR_SCHEDULABLE_STATUSES as readonly string[]).includes(
      current.status,
    )
  ) {
    throw requestNotSchedulable();
  }

  const isReschedule = current.status === "SCHEDULED";
  const previousSchedule = current.schedule ?? null;
  const scheduleLabel = formatPickupScheduleLabel(
    data.pickupDate,
    data.timeSlot,
  );

  if (
    isReschedule &&
    previousSchedule &&
    previousSchedule.pickupDate === data.pickupDate &&
    previousSchedule.timeSlot === data.timeSlot
  ) {
    throw validationError([
      {
        path: "pickupDate",
        message: "Choose a different pickup date or time slot to reschedule.",
      },
    ]);
  }

  const now = new Date();
  const operatorObjectId = new ObjectId(operator.id);
  const previousLabel = previousSchedule
    ? formatPickupScheduleLabel(
        previousSchedule.pickupDate,
        previousSchedule.timeSlot,
      )
    : null;

  const result = isReschedule
    ? await CollectionRequestModel.updateOne(
        {
          _id: requestObjectId,
          operator: operatorObjectId,
          status: "SCHEDULED",
          ...(previousSchedule
            ? { "schedule.updatedAt": previousSchedule.updatedAt }
            : { schedule: null }),
        },
        {
          $set: {
            schedule: {
              pickupDate: data.pickupDate,
              timeSlot: data.timeSlot,
              scheduledAt: previousSchedule?.scheduledAt ?? now,
              scheduledBy: previousSchedule?.scheduledBy ?? operatorObjectId,
              updatedAt: now,
              updatedBy: operatorObjectId,
            },
          },
          $push: {
            timeline: {
              type: "RESCHEDULED",
              at: now,
              byRole: "operator",
              byUser: operatorObjectId,
              message: previousLabel
                ? `Pickup rescheduled from ${previousLabel} to ${scheduleLabel}.`
                : `Pickup rescheduled for ${scheduleLabel}.`,
              meta: {
                pickupDate: data.pickupDate,
                timeSlot: data.timeSlot,
                previousPickupDate: previousSchedule?.pickupDate ?? null,
                previousTimeSlot: previousSchedule?.timeSlot ?? null,
              },
            },
          },
        },
        { runValidators: true },
      )
    : await CollectionRequestModel.updateOne(
        {
          _id: requestObjectId,
          operator: operatorObjectId,
          status: "APPROVED",
        },
        {
          $set: {
            status: "SCHEDULED",
            schedule: {
              pickupDate: data.pickupDate,
              timeSlot: data.timeSlot,
              scheduledAt: now,
              scheduledBy: operatorObjectId,
              updatedAt: now,
              updatedBy: operatorObjectId,
            },
          },
          $push: {
            timeline: {
              type: "SCHEDULED",
              at: now,
              byRole: "operator",
              byUser: operatorObjectId,
              message: `Pickup scheduled for ${scheduleLabel}.`,
              meta: {
                pickupDate: data.pickupDate,
                timeSlot: data.timeSlot,
              },
            },
          },
        },
        { runValidators: true },
      );

  if (result.modifiedCount !== 1) {
    const existing = await findOwnedRequestRecord(operator.id, requestId);
    if (!existing) throw requestNotFound();
    throw requestNotSchedulable(
      "This request's schedule changed or it can no longer be scheduled. Refresh and try again.",
    );
  }

  const updated = await findOwnedRequestRecord(operator.id, requestId);
  if (!updated) throw requestNotFound();

  await notifyRequestEvent(
    isReschedule ? "PICKUP_RESCHEDULED" : "PICKUP_SCHEDULED",
    {
      requestId: updated._id.toString(),
      requestNumber: updated.requestNumber,
      customer: {
        id: updated.customer.toString(),
        name: updated.customerSnapshot.name,
      },
      actorId: operator.id,
      actorRole: "operator",
      scheduleLabel,
      dedupeDiscriminator: isReschedule
        ? `${now.getTime()}:${data.pickupDate}:${data.timeSlot}`
        : undefined,
    },
  );

  return toDetailDto(updated);
}

/**
 * Records actual collected weights for every item on an assigned request.
 * First save moves SCHEDULED → COLLECTED; a later save while COLLECTED is a
 * correction. Each save recalculates and stores `finalFeePoisha` on the
 * server from actual grams × the unit price saved at submission. The update is
 * conditional on the observed status and `updatedAt`, so a concurrent
 * correction or fee confirmation can never be silently overwritten.
 */
export async function recordOperatorCollection(params: {
  operator: MeResponse;
  requestId: string;
  data: OperatorRequestCollectionInput;
}): Promise<OperatorRequestDetailDto> {
  const { operator, requestId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const current = await findOwnedRequestRecord(operator.id, requestId);
  if (!current) throw requestNotFound();

  if (
    !(OPERATOR_COLLECTABLE_STATUSES as readonly string[]).includes(
      current.status,
    )
  ) {
    throw requestNotCollectable();
  }

  // The payload must identify every stored item exactly once: no missing,
  // extra or duplicate rows are allowed.
  const itemIndexById = new Map<string, number>();
  current.items.forEach((item, index) => {
    itemIndexById.set(item._id.toString().toLowerCase(), index);
  });
  const seenItemIds = new Set<string>();
  const gramsByItemId = new Map<string, number>();
  const fieldErrors: ErrorField[] = [];

  data.items.forEach((input, index) => {
    const normalizedId = input.itemId.toLowerCase();
    if (!itemIndexById.has(normalizedId)) {
      fieldErrors.push({
        path: `items.${index}.itemId`,
        message: "That waste category is not part of this request.",
      });
      return;
    }
    if (seenItemIds.has(normalizedId)) {
      fieldErrors.push({
        path: `items.${index}.itemId`,
        message: "Each waste category can only be recorded once.",
      });
      return;
    }
    seenItemIds.add(normalizedId);
    gramsByItemId.set(normalizedId, input.actualGrams);
  });

  if (seenItemIds.size < current.items.length) {
    const missing = current.items.length - seenItemIds.size;
    fieldErrors.push({
      path: "items",
      message: `Record actual weight for every waste category (${missing} missing).`,
    });
  }
  if (fieldErrors.length > 0) throw validationError(fieldErrors);

  const isCorrection = current.status === "COLLECTED";
  const previousCollection = current.collection ?? null;
  const previousProof = previousCollection?.proofImage ?? null;

  // Resolve the optional proof image:
  // - omitted → keep the existing proof (none on first save);
  // - null → remove the existing proof;
  // - upload id → attach a new operator-owned `collection-proof` asset.
  let nextProofImage: ImageRef | null = previousProof;
  let uploadIdToAttach: string | null = null;
  const proofInput = data.proofImageUploadId;
  if (proofInput === null) {
    nextProofImage = null;
  } else if (typeof proofInput === "string") {
    const owned = await findOwnedUpload({
      uploadId: proofInput,
      ownerId: operator.id,
      purposes: "collection-proof",
    });
    if (!owned) {
      throw uploadFieldError(
        404,
        "UPLOAD_NOT_FOUND",
        "The selected proof image could not be found.",
      );
    }
    const attachedToThisRequest =
      owned.attachedTo?.kind === "collection-proof" &&
      owned.attachedTo.id.toString() === requestObjectId.toString();
    if (owned.attachedTo && !attachedToThisRequest) {
      throw uploadFieldError(
        409,
        "UPLOAD_ALREADY_ATTACHED",
        "This proof image is already attached to another request.",
      );
    }
    nextProofImage = { url: owned.url, publicId: owned.publicId };
    if (!attachedToThisRequest) uploadIdToAttach = proofInput;
  }

  const nextNotes =
    data.notes === undefined
      ? (previousCollection?.notes ?? null)
      : data.notes && data.notes.length > 0
        ? data.notes
        : null;

  const updatedItems: RequestItemDocument[] = current.items.map((item) => ({
    ...item,
    actualGrams: gramsByItemId.get(item._id.toString().toLowerCase()) ?? null,
  }));
  const finalFeePoisha = calculateFinalFeePoisha(
    updatedItems.map((item) => ({
      actualGrams: item.actualGrams as number,
      unitPricePoishaPerKg: item.unitPricePoishaPerKg,
    })),
  );
  const totalActualGrams = updatedItems.reduce(
    (total, item) => total + (item.actualGrams ?? 0),
    0,
  );
  const collectedAt = dhakaDateAnchor(data.collectedDate);
  const now = new Date();
  const operatorObjectId = new ObjectId(operator.id);

  let newlyAttachedUploadId: string | null = null;
  if (uploadIdToAttach) {
    try {
      const attachedUpload = await attachUpload({
        uploadId: uploadIdToAttach,
        ownerId: operator.id,
        purposes: "collection-proof",
        attachedTo: {
          kind: "collection-proof",
          id: requestObjectId.toString(),
        },
      });
      newlyAttachedUploadId = attachedUpload._id.toString();
    } catch (error) {
      if (error instanceof AppError && error.code === "UPLOAD_NOT_FOUND") {
        throw uploadFieldError(
          404,
          "UPLOAD_NOT_FOUND",
          "The selected proof image could not be found.",
        );
      }
      if (error instanceof AppError && error.code === "UPLOAD_ALREADY_ATTACHED") {
        throw uploadFieldError(
          409,
          "UPLOAD_ALREADY_ATTACHED",
          "This proof image is already attached to another request.",
        );
      }
      throw error;
    }
  }

  const kgLabel = `${(totalActualGrams / 1000).toFixed(2)} kg`;
  const categoryLabel = `${updatedItems.length} categor${updatedItems.length === 1 ? "y" : "ies"}`;
  const feeLabel = formatPoishaLabel(finalFeePoisha);
  const timelineMessage = isCorrection
    ? `Collection corrected: ${kgLabel} across ${categoryLabel}. Final fee recalculated to ${feeLabel}.`
    : `Collection recorded: ${kgLabel} across ${categoryLabel}. Final fee calculated as ${feeLabel}.`;

  let result;
  try {
    result = await CollectionRequestModel.updateOne(
      {
        _id: requestObjectId,
        operator: operatorObjectId,
        status: current.status,
        updatedAt: current.updatedAt,
      },
      {
        $set: {
          status: "COLLECTED",
          items: updatedItems,
          finalFeePoisha,
          collection: {
            proofImage: nextProofImage,
            notes: nextNotes,
            collectedAt,
            collectedBy: previousCollection?.collectedBy ?? operatorObjectId,
          },
        },
        $push: {
          timeline: {
            type: isCorrection ? "COLLECTION_UPDATED" : "COLLECTED",
            at: now,
            byRole: "operator",
            byUser: operatorObjectId,
            message: timelineMessage,
            meta: {
              collectedDate: data.collectedDate,
              totalActualGrams,
              finalFeePoisha,
            },
          },
        },
      },
      { runValidators: true },
    );
  } catch (error) {
    if (newlyAttachedUploadId) {
      await markUploadOrphaned(newlyAttachedUploadId, "collection-save-failed");
    }
    throw error;
  }

  if (result.modifiedCount !== 1) {
    if (newlyAttachedUploadId) {
      await markUploadOrphaned(newlyAttachedUploadId, "collection-save-conflict");
    }
    const existing = await findOwnedRequestRecord(operator.id, requestId);
    if (!existing) throw requestNotFound();
    throw requestNotCollectable(
      "This request changed or can no longer be collected. Refresh and try again.",
    );
  }

  // Post-commit cleanup: the replaced or removed proof asset is marked
  // orphaned for manual cleanup (ImgBB has no delete API).
  if (previousProof && previousProof.publicId !== nextProofImage?.publicId) {
    await markUploadOrphanedByPublicId({
      publicId: previousProof.publicId,
      ownerId: operator.id,
      purposes: "collection-proof",
      reason: "collection-proof-replaced",
    });
  }

  const updated = await findOwnedRequestRecord(operator.id, requestId);
  if (!updated) throw requestNotFound();

  if (!isCorrection) {
    await notifyRequestEvent("WASTE_COLLECTED", {
      requestId: updated._id.toString(),
      requestNumber: updated.requestNumber,
      customer: {
        id: updated.customer.toString(),
        name: updated.customerSnapshot.name,
      },
      operator: { id: operator.id, name: operator.name },
      actorId: operator.id,
      actorRole: "operator",
    });
  }

  return toDetailDto(updated);
}

/**
 * Confirms the server-calculated final fee while the request is COLLECTED:
 * recomputes the fee from stored actual grams × saved unit prices, moves the
 * request to AWAITING_PAYMENT and notifies the customer. After this the
 * actual weights and final fee are immutable (collection corrections are
 * rejected by the state guard). Conditional on the observed `updatedAt` so a
 * concurrent correction is never confirmed with a stale total.
 */
export async function confirmOperatorFinalFee(params: {
  operator: MeResponse;
  requestId: string;
}): Promise<OperatorRequestDetailDto> {
  const { operator, requestId } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const current = await findOwnedRequestRecord(operator.id, requestId);
  if (!current) throw requestNotFound();

  if (
    !(OPERATOR_FEE_CONFIRMABLE_STATUSES as readonly string[]).includes(
      current.status,
    )
  ) {
    throw requestNotConfirmable(
      current.finalFeePoisha !== null || current.paymentStatus !== "UNPAID"
        ? "The final fee for this request was already confirmed."
        : "The final fee can only be confirmed after collection is recorded.",
    );
  }

  const missingWeight = current.items.some(
    (item) => item.actualGrams === null || item.actualGrams === undefined,
  );
  if (missingWeight || !current.collection) {
    throw requestNotConfirmable(
      "Record actual weight for every waste category before confirming the final fee.",
    );
  }

  const finalFeePoisha = calculateFinalFeePoisha(
    current.items.map((item) => ({
      actualGrams: item.actualGrams as number,
      unitPricePoishaPerKg: item.unitPricePoishaPerKg,
    })),
  );
  const feeLabel = formatPoishaLabel(finalFeePoisha);
  const now = new Date();
  const operatorObjectId = new ObjectId(operator.id);

  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestObjectId,
      operator: operatorObjectId,
      status: "COLLECTED",
      updatedAt: current.updatedAt,
    },
    {
      $set: {
        status: "AWAITING_PAYMENT",
        finalFeePoisha,
      },
      $push: {
        timeline: {
          type: "FEE_CONFIRMED",
          at: now,
          byRole: "operator",
          byUser: operatorObjectId,
          message: `Final fee confirmed as ${feeLabel}. The customer has been notified to pay.`,
          meta: { finalFeePoisha },
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await findOwnedRequestRecord(operator.id, requestId);
    if (!existing) throw requestNotFound();
    throw requestNotConfirmable(
      "This request changed or its final fee was already confirmed. Refresh and try again.",
    );
  }

  const updated = await findOwnedRequestRecord(operator.id, requestId);
  if (!updated) throw requestNotFound();

  await notifyRequestEvent("FINAL_FEE_CONFIRMED", {
    requestId: updated._id.toString(),
    requestNumber: updated.requestNumber,
    customer: {
      id: updated.customer.toString(),
      name: updated.customerSnapshot.name,
    },
    operator: { id: operator.id, name: operator.name },
    actorId: operator.id,
    actorRole: "operator",
    amountLabel: feeLabel,
  });

  return toDetailDto(updated);
}
