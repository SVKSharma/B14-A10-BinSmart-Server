import { ObjectId, type WithId } from "mongodb";
import { z } from "zod";
import { getDatabase } from "../config/database.js";
import { normalizePhone } from "../lib/auth-policy.js";
import { AppError, type ErrorField } from "../lib/errors.js";
import { calculateLineFeePoisha } from "../lib/request-pricing.js";
import {
  authUserCollection,
  type AuthUserRecord,
} from "./auth-users.js";
import { notifyRequestEvent } from "./notifications.js";
import {
  CollectionRequestModel,
  PAYMENT_STATUSES,
  REQUEST_CANCEL_REASON_MAX,
  REQUEST_STATUSES,
  type CollectionRequestDocument,
  type ImageRef,
  type PaymentStatus,
  type PickupTimeSlot,
  type RequestActorRole,
  type RequestItemDocument,
  type RequestStatus,
} from "../models/collection-request.js";
import { escapeRequestSearch } from "./customer-requests.js";

export const ADMIN_REQUESTS_DEFAULT_LIMIT = 10;
export const ADMIN_REQUESTS_MAX_LIMIT = 50;
export const ADMIN_REQUESTS_SEARCH_MAX = 100;
export const REQUEST_REJECT_REASON_MAX = 1_000;

export const ADMIN_REQUEST_SORT_FIELDS = [
  "createdAt",
  "preferredDate",
  "updatedAt",
] as const;

/** Statuses from which an admin can cancel a request before collection. */
export const ADMIN_CANCELLABLE_STATUSES: readonly RequestStatus[] = [
  "REQUESTED",
  "APPROVED",
  "SCHEDULED",
];

/** Reassignment is only meaningful once an operator is assigned. */
export const ADMIN_REASSIGNABLE_STATUSES: readonly RequestStatus[] = [
  "APPROVED",
  "SCHEDULED",
];

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

export const adminRequestListQuerySchema = z.strictObject({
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
      ADMIN_REQUESTS_MAX_LIMIT,
      `Limit cannot be more than ${ADMIN_REQUESTS_MAX_LIMIT}.`,
    )
    .default(ADMIN_REQUESTS_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      ADMIN_REQUESTS_SEARCH_MAX,
      `Search must be ${ADMIN_REQUESTS_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  status: z
    .enum(REQUEST_STATUSES, { error: "Unsupported request status." })
    .optional(),
  paymentStatus: z
    .enum(PAYMENT_STATUSES, { error: "Unsupported payment status." })
    .optional(),
  serviceAreaId: z
    .string({ error: "Invalid service area identifier." })
    .regex(OBJECT_ID_PATTERN, "Invalid service area identifier.")
    .optional(),
  sortBy: z
    .enum(ADMIN_REQUEST_SORT_FIELDS, { error: "Unsupported sort field." })
    .default("createdAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

export const adminRequestAssignSchema = z.strictObject({
  operatorId: z
    .string({ error: "Select an active operator." })
    .regex(OBJECT_ID_PATTERN, "Invalid operator identifier."),
});

function reasonSchema(max: number, label: string) {
  return z.strictObject({
    reason: z
      .string({ error: `${label} is required.` })
      .trim()
      .min(1, `${label} is required.`)
      .max(max, `${label} must be ${max} characters or fewer.`),
  });
}

export const adminRequestRejectSchema = reasonSchema(
  REQUEST_REJECT_REASON_MAX,
  "Rejection reason",
);

export const adminRequestCancelSchema = reasonSchema(
  REQUEST_CANCEL_REASON_MAX,
  "Cancellation reason",
);

export type AdminRequestListQuery = z.infer<typeof adminRequestListQuerySchema>;
export type AdminRequestAssignInput = z.infer<typeof adminRequestAssignSchema>;
export type AdminRequestRejectInput = z.infer<typeof adminRequestRejectSchema>;
export type AdminRequestCancelInput = z.infer<typeof adminRequestCancelSchema>;

export interface AdminRequestImageDto {
  url: string;
  publicId: string;
}

export interface AdminRequestCustomerDto {
  id: string;
  name: string;
  email: string;
  phone: string;
}

export interface AdminRequestServiceAreaDto {
  id: string;
  name: string;
  city: string;
}

export interface AdminRequestOperatorSummaryDto {
  id: string;
  name: string;
}

export interface AdminRequestOperatorDto extends AdminRequestOperatorSummaryDto {
  email: string;
  phone: string | null;
  image: string | null;
  active: boolean;
}

export interface AdminRequestItemDto {
  id: string;
  category: {
    id: string;
    name: string;
    slug: string;
    image: AdminRequestImageDto;
  };
  unitPricePoishaPerKg: number;
  estimatedGrams: number;
  /** Derived from the saved unit price and estimated grams (line-rounded). */
  estimatedLineFeePoisha: number;
  description: string | null;
  wasteImage: AdminRequestImageDto | null;
  actualGrams: number | null;
  recyclableGrams: number | null;
  nonRecyclableGrams: number | null;
  processingStatus: "PENDING" | "PROCESSED";
  recyclingCenter: { name: string; address: string } | null;
  processingNotes: string | null;
  processedAt: string | null;
}

export interface AdminRequestCollectionDto {
  proofImage: AdminRequestImageDto | null;
  notes: string | null;
  collectedAt: string | null;
}

export interface AdminRequestScheduleDto {
  pickupDate: string;
  timeSlot: PickupTimeSlot;
  scheduledAt: string;
  updatedAt: string;
}

export interface AdminRequestCancellationDto {
  byRole: RequestActorRole;
  reason: string | null;
  at: string;
}

export interface AdminRequestTimelineDto {
  type: string;
  at: string;
  byRole: RequestActorRole | null;
  message: string | null;
}

export interface AdminRequestSummaryDto {
  id: string;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  customer: AdminRequestCustomerDto;
  serviceArea: AdminRequestServiceAreaDto;
  operator: AdminRequestOperatorSummaryDto | null;
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  itemCount: number;
  totalEstimatedGrams: number;
  preferredDate: string;
  preferredTimeSlot: PickupTimeSlot;
  createdAt: string;
  updatedAt: string;
}

export interface AdminRequestDetailDto {
  id: string;
  requestNumber: string;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  customer: AdminRequestCustomerDto;
  serviceArea: AdminRequestServiceAreaDto;
  pickup: {
    addressLine: string;
    preferredDate: string;
    preferredTimeSlot: PickupTimeSlot;
    instructions: string | null;
  };
  items: AdminRequestItemDto[];
  estimatedFeePoisha: number;
  finalFeePoisha: number | null;
  operator: AdminRequestOperatorDto | null;
  assignedAt: string | null;
  schedule: AdminRequestScheduleDto | null;
  collection: AdminRequestCollectionDto | null;
  rejectionReason: string | null;
  rejectedAt: string | null;
  cancellation: AdminRequestCancellationDto | null;
  paidAt: string | null;
  completedAt: string | null;
  timeline: AdminRequestTimelineDto[];
  createdAt: string;
  updatedAt: string;
}

export interface AdminRequestListResult {
  data: AdminRequestSummaryDto[];
  meta: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
}

interface OperatorIdentity {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  image: string | null;
  active: boolean;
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
): AdminRequestImageDto | null {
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

function stateConflict(code: string, message: string): AppError {
  return new AppError(409, code, message);
}

function operatorUnavailable(): AppError {
  return validationError([
    { path: "operatorId", message: "Select an active operator." },
  ]);
}

function operatorSameAsCurrent(): AppError {
  return validationError([
    {
      path: "operatorId",
      message: "Choose a different operator to reassign this request to.",
    },
  ]);
}

function parseRequestId(requestId: string): ObjectId | null {
  if (!OBJECT_ID_PATTERN.test(requestId)) return null;
  try {
    return new ObjectId(requestId);
  } catch {
    return null;
  }
}

async function findRequestRecord(
  requestId: string,
): Promise<WithId<CollectionRequestDocument> | null> {
  const objectId = parseRequestId(requestId);
  if (!objectId) return null;
  return CollectionRequestModel.findOne({ _id: objectId }).lean<
    WithId<CollectionRequestDocument> | null
  >();
}

async function findActiveOperator(
  operatorId: string,
): Promise<OperatorIdentity | null> {
  if (!OBJECT_ID_PATTERN.test(operatorId)) return null;
  const record = await authUserCollection(getDatabase()).findOne(
    {
      _id: new ObjectId(operatorId),
      role: "operator",
      disabledAt: null,
    },
    { projection: { name: 1, email: 1, phone: 1, image: 1, disabledAt: 1 } },
  );
  if (!record) return null;
  return toOperatorIdentity(record);
}

function toOperatorIdentity(
  record: Pick<
    AuthUserRecord,
    "_id" | "name" | "email" | "phone" | "image" | "disabledAt"
  >,
): OperatorIdentity {
  return {
    id: record._id.toString(),
    name: record.name,
    email: record.email,
    phone: normalizePhone(record.phone),
    image: record.image ?? null,
    active: !record.disabledAt,
  };
}

async function resolveOperator(
  operatorId: ObjectId | null | undefined,
): Promise<OperatorIdentity | null> {
  if (!operatorId) return null;
  const record = await authUserCollection(getDatabase()).findOne(
    { _id: operatorId },
    { projection: { name: 1, email: 1, phone: 1, image: 1, disabledAt: 1 } },
  );
  if (!record) return null;
  return toOperatorIdentity(record);
}

function mapItem(item: RequestItemDocument): AdminRequestItemDto {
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

function toCustomerDto(record: {
  customer: ObjectId;
  customerSnapshot: { name: string; email: string; phone: string };
}): AdminRequestCustomerDto {
  return {
    id: record.customer.toString(),
    name: record.customerSnapshot.name,
    email: record.customerSnapshot.email,
    phone: record.customerSnapshot.phone,
  };
}

function toServiceAreaDto(record: {
  serviceArea: { id: ObjectId; name: string; city: string };
}): AdminRequestServiceAreaDto {
  return {
    id: record.serviceArea.id.toString(),
    name: record.serviceArea.name,
    city: record.serviceArea.city,
  };
}

function toSummaryDto(
  record: WithId<CollectionRequestDocument>,
  operator: AdminRequestOperatorSummaryDto | null,
): AdminRequestSummaryDto {
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber,
    status: record.status,
    paymentStatus: record.paymentStatus,
    customer: toCustomerDto(record),
    serviceArea: toServiceAreaDto(record),
    operator,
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
  operator: OperatorIdentity | null,
): AdminRequestDetailDto {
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
    operator: operator
      ? {
          id: operator.id,
          name: operator.name,
          email: operator.email,
          phone: operator.phone,
          image: operator.image,
          active: operator.active,
        }
      : null,
    assignedAt: toIso(record.assignedAt),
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

async function loadDetailResponse(
  requestId: string,
): Promise<AdminRequestDetailDto> {
  const record = await findRequestRecord(requestId);
  if (!record) throw requestNotFound();
  const operator = await resolveOperator(record.operator);
  return toDetailDto(record, operator);
}

function notificationContextFromRecord(
  record: WithId<CollectionRequestDocument>,
) {
  return {
    requestId: record._id.toString(),
    requestNumber: record.requestNumber,
    customer: {
      id: record.customer.toString(),
      name: record.customerSnapshot.name,
    },
  };
}

/**
 * Admin request list: every customer's requests with server-side search
 * (request number OR customer name snapshot), status/payment/area filters,
 * date sorting and pagination.
 */
export async function listAdminRequests(
  query: AdminRequestListQuery,
): Promise<AdminRequestListResult> {
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
  if (query.serviceAreaId) {
    filter["serviceArea.id"] = new ObjectId(query.serviceAreaId);
  }
  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRequestSearch(search), "i");
    filter.$or = [
      { requestNumber: regex },
      { "customerSnapshot.name": regex },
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

  const operatorIds = Array.from(
    new Set(
      records
        .map((record) => record.operator?.toString())
        .filter((value): value is string => typeof value === "string"),
    ),
  ).map((id) => new ObjectId(id));

  const operatorNames = new Map<string, string>();
  if (operatorIds.length > 0) {
    const operators = await authUserCollection(getDatabase())
      .find(
        { _id: { $in: operatorIds } },
        { projection: { _id: 1, name: 1 } },
      )
      .toArray();
    for (const operator of operators) {
      operatorNames.set(operator._id.toString(), operator.name);
    }
  }

  return {
    data: records.map((record) => {
      const operatorId = record.operator?.toString();
      const operatorName = operatorId
        ? operatorNames.get(operatorId)
        : undefined;
      return toSummaryDto(
        record,
        operatorId && operatorName
          ? { id: operatorId, name: operatorName }
          : null,
      );
    }),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

/** Full admin request detail. Malformed and unknown ids both return 404. */
export async function getAdminRequestDetail(
  requestId: string,
): Promise<AdminRequestDetailDto> {
  return loadDetailResponse(requestId);
}

/**
 * Approves one REQUESTED request and assigns an active operator in a single
 * conditional update. Losing a race returns 409 `REQUEST_NOT_APPROVABLE`
 * without side effects; notifications are delivered after the update commits.
 */
export async function approveAdminRequest(params: {
  actorId: string;
  requestId: string;
  data: AdminRequestAssignInput;
}): Promise<AdminRequestDetailDto> {
  const { actorId, requestId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const operator = await findActiveOperator(data.operatorId);
  if (!operator) throw operatorUnavailable();

  const now = new Date();
  const adminObjectId = new ObjectId(actorId);
  const operatorObjectId = new ObjectId(operator.id);

  const result = await CollectionRequestModel.updateOne(
    { _id: requestObjectId, status: "REQUESTED" },
    {
      $set: {
        status: "APPROVED",
        operator: operatorObjectId,
        assignedAt: now,
        assignedBy: adminObjectId,
      },
      $push: {
        timeline: {
          type: "APPROVED",
          at: now,
          byRole: "admin",
          byUser: adminObjectId,
          message: `Request approved and assigned to ${operator.name}.`,
          meta: {
            operatorId: operator.id,
            operatorName: operator.name,
          },
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await CollectionRequestModel.findById(requestObjectId)
      .select({ status: 1 })
      .lean<{ _id: ObjectId; status: RequestStatus } | null>();
    if (!existing) throw requestNotFound();
    throw stateConflict(
      "REQUEST_NOT_APPROVABLE",
      "This request can no longer be approved.",
    );
  }

  const updated = await findRequestRecord(requestId);
  if (!updated) throw requestNotFound();

  await notifyRequestEvent("REQUEST_APPROVED", {
    ...notificationContextFromRecord(updated),
    operator: { id: operator.id, name: operator.name },
    actorId,
    actorRole: "admin",
  });

  return toDetailDto(updated, operator);
}

/**
 * Reassigns an already-assigned request in `APPROVED` or `SCHEDULED` to a
 * different active operator. The status is kept unchanged. The conditional
 * update pins the operator observed before the write so two concurrent
 * reassignments cannot overwrite each other.
 */
export async function reassignAdminRequest(params: {
  actorId: string;
  requestId: string;
  data: AdminRequestAssignInput;
}): Promise<AdminRequestDetailDto> {
  const { actorId, requestId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const operator = await findActiveOperator(data.operatorId);
  if (!operator) throw operatorUnavailable();

  const current = await findRequestRecord(requestId);
  if (!current) throw requestNotFound();
  if (
    !(ADMIN_REASSIGNABLE_STATUSES as readonly string[]).includes(
      current.status,
    ) ||
    !current.operator
  ) {
    throw stateConflict(
      "REQUEST_NOT_REASSIGNABLE",
      "This request can no longer be reassigned.",
    );
  }

  const previousOperatorId = current.operator.toString();
  const previousOperator = await resolveOperator(current.operator);
  if (!previousOperator) {
    throw stateConflict(
      "REQUEST_NOT_REASSIGNABLE",
      "This request can no longer be reassigned.",
    );
  }
  if (previousOperator.id === operator.id) throw operatorSameAsCurrent();

  const now = new Date();
  const adminObjectId = new ObjectId(actorId);
  const nextOperatorObjectId = new ObjectId(operator.id);

  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestObjectId,
      status: { $in: [...ADMIN_REASSIGNABLE_STATUSES] },
      operator: new ObjectId(previousOperatorId),
    },
    {
      $set: {
        operator: nextOperatorObjectId,
        assignedAt: now,
        assignedBy: adminObjectId,
      },
      $push: {
        timeline: {
          type: "REASSIGNED",
          at: now,
          byRole: "admin",
          byUser: adminObjectId,
          message: `Reassigned from ${previousOperator.name} to ${operator.name}.`,
          meta: {
            previousOperatorId: previousOperator.id,
            previousOperatorName: previousOperator.name,
            operatorId: operator.id,
            operatorName: operator.name,
          },
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await CollectionRequestModel.findById(requestObjectId)
      .select({ status: 1 })
      .lean<{ _id: ObjectId; status: RequestStatus } | null>();
    if (!existing) throw requestNotFound();
    throw stateConflict(
      "REQUEST_NOT_REASSIGNABLE",
      "This request can no longer be reassigned.",
    );
  }

  const updated = await findRequestRecord(requestId);
  if (!updated) throw requestNotFound();

  await notifyRequestEvent("REQUEST_REASSIGNED", {
    ...notificationContextFromRecord(updated),
    operator: { id: operator.id, name: operator.name },
    previousOperator: {
      id: previousOperator.id,
      name: previousOperator.name,
    },
    actorId,
    actorRole: "admin",
  });

  return toDetailDto(updated, operator);
}

/**
 * Rejects a REQUESTED request with a required reason. Only REQUESTED requests
 * can be rejected; any other state returns 409 `REQUEST_NOT_REJECTABLE`.
 */
export async function rejectAdminRequest(params: {
  actorId: string;
  requestId: string;
  data: AdminRequestRejectInput;
}): Promise<AdminRequestDetailDto> {
  const { actorId, requestId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const now = new Date();
  const adminObjectId = new ObjectId(actorId);

  const result = await CollectionRequestModel.updateOne(
    { _id: requestObjectId, status: "REQUESTED" },
    {
      $set: {
        status: "REJECTED",
        rejectionReason: data.reason,
        rejectedAt: now,
      },
      $push: {
        timeline: {
          type: "REJECTED",
          at: now,
          byRole: "admin",
          byUser: adminObjectId,
          message: "Request rejected by admin.",
          meta: { reason: data.reason },
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await CollectionRequestModel.findById(requestObjectId)
      .select({ status: 1 })
      .lean<{ _id: ObjectId; status: RequestStatus } | null>();
    if (!existing) throw requestNotFound();
    throw stateConflict(
      "REQUEST_NOT_REJECTABLE",
      "Only requests that are still awaiting review can be rejected.",
    );
  }

  const updated = await findRequestRecord(requestId);
  if (!updated) throw requestNotFound();

  await notifyRequestEvent("REQUEST_REJECTED", {
    ...notificationContextFromRecord(updated),
    reason: data.reason,
    actorId,
    actorRole: "admin",
  });

  return toDetailDto(updated, null);
}

/**
 * Cancels a request in `REQUESTED`, `APPROVED` or `SCHEDULED` with a required
 * reason. The admin actor is excluded from notifications; the customer and an
 * assigned operator (if any) are notified after the update commits.
 */
export async function cancelAdminRequest(params: {
  actorId: string;
  requestId: string;
  data: AdminRequestCancelInput;
}): Promise<AdminRequestDetailDto> {
  const { actorId, requestId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId) throw requestNotFound();

  const now = new Date();
  const adminObjectId = new ObjectId(actorId);

  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestObjectId,
      status: { $in: [...ADMIN_CANCELLABLE_STATUSES] },
    },
    {
      $set: {
        status: "CANCELLED",
        cancellation: {
          byRole: "admin",
          byUser: adminObjectId,
          reason: data.reason,
          at: now,
        },
      },
      $push: {
        timeline: {
          type: "CANCELLED",
          at: now,
          byRole: "admin",
          byUser: adminObjectId,
          message: "Cancelled by admin.",
          meta: { reason: data.reason },
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await CollectionRequestModel.findById(requestObjectId)
      .select({ status: 1 })
      .lean<{ _id: ObjectId; status: RequestStatus } | null>();
    if (!existing) throw requestNotFound();
    throw stateConflict(
      "REQUEST_NOT_CANCELLABLE",
      "This request can no longer be cancelled.",
    );
  }

  const updated = await findRequestRecord(requestId);
  if (!updated) throw requestNotFound();
  const operator = await resolveOperator(updated.operator);

  await notifyRequestEvent("REQUEST_CANCELLED", {
    ...notificationContextFromRecord(updated),
    operator: operator ? { id: operator.id, name: operator.name } : null,
    reason: data.reason,
    actorId,
    actorRole: "admin",
  });

  return toDetailDto(updated, operator);
}
