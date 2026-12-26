import { ObjectId, type WithId } from "mongodb";
import { z } from "zod";
import { AppError, type ErrorField } from "../lib/errors.js";
import { isDhakaDateTodayOrLater, isValidDateOnly } from "../lib/dhaka-date.js";
import { formatPickupScheduleLabel } from "../lib/pickup-schedule.js";
import { calculateLineFeePoisha } from "../lib/request-pricing.js";
import type { MeResponse } from "./auth-users.js";
import { escapeRequestSearch } from "./customer-requests.js";
import { notifyRequestEvent } from "./notifications.js";
import {
  CollectionRequestModel,
  PICKUP_TIME_SLOTS,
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

export type OperatorRequestListQuery = z.infer<
  typeof operatorRequestListQuerySchema
>;
export type OperatorRequestScheduleInput = z.infer<
  typeof operatorRequestScheduleSchema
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

function requestNotFound(): AppError {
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

function parseRequestId(requestId: string): ObjectId | null {
  if (!OBJECT_ID_PATTERN.test(requestId)) return null;
  try {
    return new ObjectId(requestId);
  } catch {
    return null;
  }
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

function toDetailDto(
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

async function findOwnedRequestRecord(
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
