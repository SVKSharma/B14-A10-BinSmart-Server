import { ObjectId, type WithId } from "mongodb";
import { z } from "zod";
import { AppError, type ErrorField } from "../lib/errors.js";
import { REQUEST_MAX_GRAMS } from "../lib/request-pricing.js";
import { escapeRequestSearch } from "./customer-requests.js";
import { notifyRequestEvent } from "./notifications.js";
import {
  findOwnedRequestRecord,
  parseRequestId,
  requestNotFound,
  toDetailDto,
} from "./operator-requests.js";
import type { MeResponse } from "./auth-users.js";
import {
  CollectionRequestModel,
  type CollectionRequestDocument,
  type RequestItemDocument,
} from "../models/collection-request.js";
import {
  RecyclingCenterModel,
  type RecyclingCenterDocument,
} from "../models/recycling-center.js";

export const OPERATOR_RECYCLING_DEFAULT_LIMIT = 10;
export const OPERATOR_RECYCLING_MAX_LIMIT = 50;
export const OPERATOR_RECYCLING_SEARCH_MAX = 100;
export const OPERATOR_RECYCLING_NOTES_MAX = 1_000;
export const OPERATOR_RECYCLING_SORT_FIELDS = [
  "paidAt",
  "createdAt",
  "updatedAt",
] as const;
export const OPERATOR_RECYCLING_STATUSES = ["PAID", "COMPLETED"] as const;
export type OperatorRecyclingStatus = (typeof OPERATOR_RECYCLING_STATUSES)[number];

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

export const operatorRecyclingListQuerySchema = z.strictObject({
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
      OPERATOR_RECYCLING_MAX_LIMIT,
      `Limit cannot be more than ${OPERATOR_RECYCLING_MAX_LIMIT}.`,
    )
    .default(OPERATOR_RECYCLING_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      OPERATOR_RECYCLING_SEARCH_MAX,
      `Search must be ${OPERATOR_RECYCLING_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  status: z
    .enum(OPERATOR_RECYCLING_STATUSES, { error: "Unsupported request status." })
    .optional(),
  sortBy: z
    .enum(OPERATOR_RECYCLING_SORT_FIELDS, {
      error: "Unsupported sort field.",
    })
    .default("paidAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

/**
 * Strict recycling payload for one collected item. Actual collected weight is
 * never accepted here — it comes from the saved collection record. Unknown
 * keys (including `actualGrams`, totals or statuses) are rejected.
 */
export const operatorRecyclingItemSchema = z.strictObject({
  recyclableGrams: z
    .number({ error: "Enter the recyclable weight." })
    .int("Recyclable weight must be a whole number of grams.")
    .min(0, "Recyclable weight cannot be negative.")
    .max(
      REQUEST_MAX_GRAMS,
      `Recyclable weight cannot exceed ${REQUEST_MAX_GRAMS} grams.`,
    ),
  nonRecyclableGrams: z
    .number({ error: "Enter the non-recyclable weight." })
    .int("Non-recyclable weight must be a whole number of grams.")
    .min(0, "Non-recyclable weight cannot be negative.")
    .max(
      REQUEST_MAX_GRAMS,
      `Non-recyclable weight cannot exceed ${REQUEST_MAX_GRAMS} grams.`,
    ),
  recyclingCenterId: z
    .string({ error: "Invalid recycling centre." })
    .regex(OBJECT_ID_PATTERN, "Invalid recycling centre.")
    .nullable()
    .optional(),
  processingNotes: z
    .string({ error: "Processing notes are required." })
    .trim()
    .min(1, "Processing notes are required.")
    .max(
      OPERATOR_RECYCLING_NOTES_MAX,
      `Processing notes must be ${OPERATOR_RECYCLING_NOTES_MAX} characters or fewer.`,
    ),
});

/** Complete-request requests carry no body fields; unknown keys are rejected. */
export const operatorRequestCompleteSchema = z.strictObject({});

export type OperatorRecyclingListQuery = z.infer<
  typeof operatorRecyclingListQuerySchema
>;
export type OperatorRecyclingItemInput = z.infer<
  typeof operatorRecyclingItemSchema
>;

export interface OperatorRecyclingCenterDto {
  id: string;
  name: string;
  address: string;
  description: string;
}

export interface OperatorRecyclingItemProgressDto {
  id: string;
  categoryName: string;
  categorySlug: string;
  actualGrams: number | null;
  recyclableGrams: number | null;
  nonRecyclableGrams: number | null;
  processingStatus: "PENDING" | "PROCESSED";
}

export interface OperatorRecyclingSummaryDto {
  id: string;
  requestNumber: string;
  status: OperatorRecyclingStatus;
  paymentStatus: "PAID";
  customer: { name: string; phone: string };
  paidAt: string | null;
  completedAt: string | null;
  itemCount: number;
  processedItemCount: number;
  pendingItemCount: number;
  totalActualGrams: number;
  totalRecyclableGrams: number;
  totalNonRecyclableGrams: number;
  items: OperatorRecyclingItemProgressDto[];
  createdAt: string;
  updatedAt: string;
}

export interface OperatorRecyclingListResult {
  data: OperatorRecyclingSummaryDto[];
  meta: { page: number; limit: number; total: number; pages: number };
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

function processingError(
  code: string,
  message: string,
  fields?: ErrorField[],
): AppError {
  return new AppError(409, code, message, fields);
}

function fieldError(path: string, message: string): AppError {
  return new AppError(422, "VALIDATION_ERROR", "Validation failed", [
    { path, message },
  ]);
}

function itemNotFound(): AppError {
  return new AppError(
    404,
    "ITEM_NOT_FOUND",
    "That waste category item could not be found on this request.",
  );
}

function requestNotRecyclable(
  message = "Recycling can only be recorded after payment is verified.",
): AppError {
  return processingError("REQUEST_NOT_RECYCLABLE", message);
}

function isRecyclableStatus(status: string): boolean {
  return status === "PAID" || status === "COMPLETED";
}

function sumField(
  items: RequestItemDocument[],
  field: "actualGrams" | "recyclableGrams" | "nonRecyclableGrams",
): number {
  return items.reduce((total, item) => total + (item[field] ?? 0), 0);
}

function formatGramsLabel(grams: number): string {
  const kg = grams / 1000;
  const text = Number.isInteger(kg)
    ? kg.toLocaleString("en-US")
    : kg.toLocaleString("en-US", { maximumFractionDigits: 3 });
  return `${text} kg`;
}

function toSummaryDto(
  record: WithId<CollectionRequestDocument>,
): OperatorRecyclingSummaryDto {
  const processed = record.items.filter(
    (item) => item.processingStatus === "PROCESSED",
  );
  return {
    id: record._id.toString(),
    requestNumber: record.requestNumber,
    status: record.status as OperatorRecyclingStatus,
    paymentStatus: "PAID",
    customer: {
      name: record.customerSnapshot.name,
      phone: record.customerSnapshot.phone,
    },
    paidAt: toIso(record.paidAt),
    completedAt: toIso(record.completedAt),
    itemCount: record.items.length,
    processedItemCount: processed.length,
    pendingItemCount: record.items.length - processed.length,
    totalActualGrams: sumField(record.items, "actualGrams"),
    totalRecyclableGrams: sumField(processed, "recyclableGrams"),
    totalNonRecyclableGrams: sumField(processed, "nonRecyclableGrams"),
    items: record.items.map((item) => ({
      id: item._id.toString(),
      categoryName: item.categorySnapshot.name,
      categorySlug: item.categorySnapshot.slug,
      actualGrams: item.actualGrams ?? null,
      recyclableGrams: item.recyclableGrams ?? null,
      nonRecyclableGrams: item.nonRecyclableGrams ?? null,
      processingStatus: item.processingStatus,
    })),
    createdAt: toIsoRequired(record.createdAt),
    updatedAt: toIsoRequired(record.updatedAt),
  };
}

/**
 * Lists only the signed-in operator's own paid or completed requests with
 * per-item recycling progress. `operator` is always pinned to the caller.
 */
export async function listOperatorRecycling(
  operatorId: string,
  query: OperatorRecyclingListQuery,
): Promise<OperatorRecyclingListResult> {
  if (!OBJECT_ID_PATTERN.test(operatorId)) {
    return {
      data: [],
      meta: { page: query.page, limit: query.limit, total: 0, pages: 1 },
    };
  }

  const filter: Record<string, unknown> = {
    operator: new ObjectId(operatorId),
    status: query.status ? query.status : { $in: ["PAID", "COMPLETED"] },
    paymentStatus: "PAID",
  };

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
  const sort: Record<string, 1 | -1> = {
    [query.sortBy]: direction,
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

/** Active, non-deleted recycling centres for the operator's select control. */
export async function listOperatorRecyclingCenters(): Promise<
  OperatorRecyclingCenterDto[]
> {
  const records = await RecyclingCenterModel.find({
    active: true,
    deletedAt: null,
  })
    .sort({ name: 1, _id: 1 })
    .lean<WithId<RecyclingCenterDocument>[]>();
  return records.map((center) => ({
    id: center._id.toString(),
    name: center.name,
    address: center.address,
    description: center.description,
  }));
}

/**
 * Recycling workspace detail for one own paid/completed request. Unpaid
 * requests return 409 `REQUEST_NOT_RECYCLABLE`; foreign/unknown/malformed ids
 * return the shared 404.
 */
export async function getOperatorRecyclingDetail(
  operatorId: string,
  requestId: string,
) {
  const record = await findOwnedRequestRecord(operatorId, requestId);
  if (!record) throw requestNotFound();
  if (!isRecyclableStatus(record.status)) {
    throw requestNotRecyclable(
      record.status === "AWAITING_PAYMENT"
        ? "Recycling opens after the customer's payment is verified."
        : "This request is not paid, so recycling cannot be recorded.",
    );
  }
  return toDetailDto(record);
}

/**
 * Records or corrects recycling data for one item of an own PAID request.
 * Actual weight comes from the saved collection and is never accepted from
 * the client; recyclable + non-recyclable must equal it exactly. Completed
 * requests are immutable. The update is conditional on the observed request
 * `updatedAt` so concurrent corrections cannot overwrite each other.
 */
export async function saveOperatorItemRecycling(params: {
  operator: MeResponse;
  requestId: string;
  itemId: string;
  data: OperatorRecyclingItemInput;
}) {
  const { operator, requestId, itemId, data } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId || !OBJECT_ID_PATTERN.test(operator.id)) {
    throw requestNotFound();
  }
  if (!OBJECT_ID_PATTERN.test(itemId)) throw itemNotFound();
  const itemObjectId = new ObjectId(itemId);

  const current = await findOwnedRequestRecord(operator.id, requestId);
  if (!current) throw requestNotFound();

  if (current.status === "COMPLETED") {
    throw processingError(
      "RECYCLING_LOCKED",
      "Recycling records are read-only after the request is completed.",
    );
  }
  if (current.status !== "PAID" || current.paymentStatus !== "PAID") {
    throw requestNotRecyclable();
  }

  const item = current.items.find(
    (entry) => entry._id.toString() === itemObjectId.toString(),
  );
  if (!item) throw itemNotFound();
  if (item.actualGrams === null || item.actualGrams === undefined) {
    throw processingError(
      "REQUEST_NOT_RECYCLABLE",
      "Actual collected weight is missing for this item, so recycling cannot be recorded.",
    );
  }

  const actualGrams = item.actualGrams;
  const total = data.recyclableGrams + data.nonRecyclableGrams;
  if (total !== actualGrams) {
    throw fieldError(
      "recyclableGrams",
      `Recyclable and non-recyclable weights must add up to the actual collected weight (${formatGramsLabel(actualGrams)}).`,
    );
  }

  let centerSnapshot: {
    id: ObjectId;
    name: string;
    address: string;
  } | null = null;
  if (data.recyclingCenterId) {
    const center = await RecyclingCenterModel.findOne({
      _id: new ObjectId(data.recyclingCenterId),
      active: true,
      deletedAt: null,
    }).lean<WithId<RecyclingCenterDocument> | null>();
    if (!center) {
      throw fieldError(
        "recyclingCenterId",
        "Select an active recycling centre.",
      );
    }
    centerSnapshot = {
      id: center._id,
      name: center.name,
      address: center.address,
    };
  }

  const now = new Date();
  const operatorObjectId = new ObjectId(operator.id);
  const isCorrection = item.processingStatus === "PROCESSED";
  const processedAt = item.processedAt ?? now;
  const categoryName = item.categorySnapshot.name;
  const message =
    `Recycling ${isCorrection ? "corrected" : "recorded"} for ${categoryName}: ` +
    `${formatGramsLabel(data.recyclableGrams)} recyclable, ${formatGramsLabel(data.nonRecyclableGrams)} non-recyclable` +
    `${centerSnapshot ? ` at ${centerSnapshot.name}` : ""}.`;

  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestObjectId,
      operator: operatorObjectId,
      status: "PAID",
      paymentStatus: "PAID",
      updatedAt: current.updatedAt,
      "items._id": itemObjectId,
    },
    {
      $set: {
        "items.$[item].recyclableGrams": data.recyclableGrams,
        "items.$[item].nonRecyclableGrams": data.nonRecyclableGrams,
        "items.$[item].recyclingCenter": centerSnapshot,
        "items.$[item].processingNotes": data.processingNotes,
        "items.$[item].processingStatus": "PROCESSED",
        "items.$[item].processedAt": processedAt,
        "items.$[item].processedBy": operatorObjectId,
      },
      $push: {
        timeline: {
          type: "RECYCLING_COMPLETED",
          at: now,
          byRole: "operator",
          byUser: operatorObjectId,
          message,
          meta: {
            itemId: itemObjectId.toString(),
            categoryName,
            recyclableGrams: data.recyclableGrams,
            nonRecyclableGrams: data.nonRecyclableGrams,
            recyclingCenterId: centerSnapshot?.id.toString() ?? null,
            correction: isCorrection,
          },
        },
      },
    },
    {
      arrayFilters: [{ "item._id": itemObjectId }],
      runValidators: true,
    },
  );

  if (result.modifiedCount !== 1) {
    const existing = await findOwnedRequestRecord(operator.id, requestId);
    if (!existing) throw requestNotFound();
    if (existing.status === "COMPLETED") {
      throw processingError(
        "RECYCLING_LOCKED",
        "Recycling records are read-only after the request is completed.",
      );
    }
    if (existing.status !== "PAID" || existing.paymentStatus !== "PAID") {
      throw requestNotRecyclable();
    }
    throw processingError(
      "RECYCLING_CONFLICT",
      "This request changed while saving. Refresh and try again.",
    );
  }

  const updated = await findOwnedRequestRecord(operator.id, requestId);
  if (!updated) throw requestNotFound();

  if (updated.items.every((entry) => entry.processingStatus === "PROCESSED")) {
    await notifyRequestEvent("RECYCLING_COMPLETED", {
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
 * Marks an own PAID request COMPLETED once every waste category has been
 * processed. Sets `completedAt`, appends a timeline entry, notifies the
 * customer and locks all recycling records. Never touches payment state.
 */
export async function completeOperatorRequest(params: {
  operator: MeResponse;
  requestId: string;
}) {
  const { operator, requestId } = params;
  const requestObjectId = parseRequestId(requestId);
  if (!requestObjectId || !OBJECT_ID_PATTERN.test(operator.id)) {
    throw requestNotFound();
  }

  const current = await findOwnedRequestRecord(operator.id, requestId);
  if (!current) throw requestNotFound();

  if (current.status === "COMPLETED") {
    throw processingError(
      "REQUEST_ALREADY_COMPLETED",
      "This request is already completed.",
    );
  }
  if (current.status !== "PAID" || current.paymentStatus !== "PAID") {
    throw processingError(
      "REQUEST_NOT_RECYCLABLE",
      "The request must be paid before it can be completed.",
    );
  }

  const unprocessed = current.items.filter(
    (item) => item.processingStatus !== "PROCESSED",
  );
  if (unprocessed.length > 0) {
    throw processingError(
      "RECYCLING_INCOMPLETE",
      `${unprocessed.length} waste categor${unprocessed.length === 1 ? "y has" : "ies have"} not been processed yet. Record recycling for every item before completing the request.`,
    );
  }

  const invalid = current.items.some(
    (item) =>
      item.recyclableGrams === null ||
      item.recyclableGrams === undefined ||
      item.nonRecyclableGrams === null ||
      item.nonRecyclableGrams === undefined ||
      item.actualGrams === null ||
      item.actualGrams === undefined ||
      item.recyclableGrams + item.nonRecyclableGrams !== item.actualGrams,
  );
  if (invalid) {
    throw processingError(
      "RECYCLING_INCOMPLETE",
      "Every processed item needs recyclable and non-recyclable weights that match its actual collected weight.",
    );
  }

  const now = new Date();
  const operatorObjectId = new ObjectId(operator.id);

  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestObjectId,
      operator: operatorObjectId,
      status: "PAID",
      paymentStatus: "PAID",
      updatedAt: current.updatedAt,
      items: {
        $not: { $elemMatch: { processingStatus: { $ne: "PROCESSED" } } },
      },
    },
    {
      $set: {
        status: "COMPLETED",
        completedAt: now,
      },
      $push: {
        timeline: {
          type: "COMPLETED",
          at: now,
          byRole: "operator",
          byUser: operatorObjectId,
          message:
            "All waste categories processed. The request is marked completed.",
        },
      },
    },
    { runValidators: true },
  );

  if (result.modifiedCount !== 1) {
    const existing = await findOwnedRequestRecord(operator.id, requestId);
    if (!existing) throw requestNotFound();
    if (existing.status === "COMPLETED") {
      throw processingError(
        "REQUEST_ALREADY_COMPLETED",
        "This request is already completed.",
      );
    }
    if (existing.status !== "PAID" || existing.paymentStatus !== "PAID") {
      throw processingError(
        "REQUEST_NOT_RECYCLABLE",
        "The request must be paid before it can be completed.",
      );
    }
    throw processingError(
      "RECYCLING_INCOMPLETE",
      "This request changed while completing. Refresh to see the latest recycling progress.",
    );
  }

  const updated = await findOwnedRequestRecord(operator.id, requestId);
  if (!updated) throw requestNotFound();

  await notifyRequestEvent("REQUEST_COMPLETED", {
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

  return toDetailDto(updated);
}
