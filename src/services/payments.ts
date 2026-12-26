import { randomBytes } from "node:crypto";
import { ObjectId, type WithId } from "mongodb";
import { z } from "zod";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { AppError } from "../lib/errors.js";
import { formatPoishaLabel } from "../lib/money.js";
import {
  CollectionRequestModel,
  type CollectionRequestDocument,
} from "../models/collection-request.js";
import {
  PaymentModel,
  PAYMENT_ATTEMPT_STATUSES,
  type PaymentAttemptStatus,
  type PaymentCurrency,
  type PaymentDocument,
  type PaymentProvider,
  type PaymentTimelineEntry,
  type PaymentTimelineType,
} from "../models/payment.js";
import type { MeResponse } from "./auth-users.js";
import { escapeRequestSearch } from "./customer-requests.js";
import { notifyRequestEvent } from "./notifications.js";
import {
  assertPaymentProviderConfigured,
  type PaymentCallbackHint,
  type PaymentProviderAdapter,
  type VerifiedProviderOutcome,
} from "./payment-provider.js";

export const CUSTOMER_PAYMENTS_DEFAULT_LIMIT = 10;
export const CUSTOMER_PAYMENTS_MAX_LIMIT = 50;
export const CUSTOMER_PAYMENTS_SEARCH_MAX = 100;
export const PAYMENT_CHECKOUT_REUSE_MS = 30 * 60_000;
export const PAYMENT_IN_PROGRESS_STALE_MS = 2 * 60_000;

export const PAYMENT_PROVIDER_LABELS: Record<PaymentProvider, string> = {
  sslcommerz: "SSLCommerz",
  stripe: "Stripe",
};

export const CUSTOMER_PAYMENT_SORT_FIELDS = [
  "createdAt",
  "amountPoisha",
] as const;

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const TRAN_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export const customerPaymentListQuerySchema = z.strictObject({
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
      CUSTOMER_PAYMENTS_MAX_LIMIT,
      `Limit cannot be more than ${CUSTOMER_PAYMENTS_MAX_LIMIT}.`,
    )
    .default(CUSTOMER_PAYMENTS_DEFAULT_LIMIT),
  q: z
    .string({ error: "Search must be text." })
    .trim()
    .max(
      CUSTOMER_PAYMENTS_SEARCH_MAX,
      `Search must be ${CUSTOMER_PAYMENTS_SEARCH_MAX} characters or fewer.`,
    )
    .optional(),
  status: z
    .enum(PAYMENT_ATTEMPT_STATUSES, {
      error: "Unsupported payment status.",
    })
    .optional(),
  sortBy: z
    .enum(CUSTOMER_PAYMENT_SORT_FIELDS, {
      error: "Unsupported sort field.",
    })
    .default("createdAt"),
  sortOrder: z
    .enum(["asc", "desc"], { error: "Sort order must be asc or desc." })
    .default("desc"),
});

/** Pay Now carries no client amount, fee, currency or status fields. */
export const paymentPayBodySchema = z.strictObject({});

export type CustomerPaymentListQuery = z.infer<
  typeof customerPaymentListQuerySchema
>;

export interface CustomerPaymentSummaryDto {
  id: string;
  requestId: string;
  requestNumber: string;
  tranId: string;
  amountPoisha: number;
  currency: PaymentCurrency;
  provider: PaymentProvider;
  providerLabel: string;
  method: string | null;
  status: PaymentAttemptStatus;
  failureCode: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerPaymentTimelineDto {
  type: PaymentTimelineType;
  at: string;
  message: string | null;
}

export interface CustomerPaymentDetailDto extends CustomerPaymentSummaryDto {
  reviewReason: string | null;
  timeline: CustomerPaymentTimelineDto[];
}

export interface CustomerPaymentListMeta {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface CustomerPaymentListResult {
  data: CustomerPaymentSummaryDto[];
  meta: CustomerPaymentListMeta;
}

/**
 * One-time checkout handoff returned by Pay Now. `checkoutUrl` and
 * `providerSessionId` never appear in payment list or detail responses.
 */
export interface CustomerPaymentCheckoutDto {
  id: string;
  requestId: string;
  requestNumber: string;
  tranId: string;
  amountPoisha: number;
  currency: PaymentCurrency;
  provider: PaymentProvider;
  providerLabel: string;
  status: "PENDING";
  checkoutUrl: string;
  reused: boolean;
  createdAt: string;
}

export type PaymentCallbackOutcome =
  | "SUCCESS"
  | "FAILED"
  | "CANCELLED"
  | "NEEDS_REVIEW"
  | "IGNORED";

export interface PaymentCallbackResult {
  attempt: CustomerPaymentDetailDto;
  outcome: PaymentCallbackOutcome;
}

function isObjectIdString(value: string): boolean {
  return OBJECT_ID_PATTERN.test(value);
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

function clipText(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function paymentNotFound(): AppError {
  return new AppError(
    404,
    "PAYMENT_NOT_FOUND",
    "That payment attempt could not be found.",
  );
}

function requestNotFound(): AppError {
  return new AppError(
    404,
    "REQUEST_NOT_FOUND",
    "That collection request could not be found.",
  );
}

function requestNotPayable(message = "This request is not awaiting payment."): AppError {
  return new AppError(409, "REQUEST_NOT_PAYABLE", message);
}

function paymentAlreadyPaid(): AppError {
  return new AppError(
    409,
    "PAYMENT_ALREADY_PAID",
    "This request has already been paid.",
  );
}

function paymentUnderReview(): AppError {
  return new AppError(
    409,
    "PAYMENT_UNDER_REVIEW",
    "This payment needs review before another attempt can be made.",
  );
}

function paymentInProgress(): AppError {
  return new AppError(
    409,
    "PAYMENT_IN_PROGRESS",
    "A payment checkout is already being prepared. Please try again in a moment.",
  );
}

function assertCompleteCustomer(customer: MeResponse): void {
  if (customer.role !== "customer") {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Only customers can pay for collection requests.",
    );
  }
  if (!customer.onboardingComplete || !customer.phone) {
    throw new AppError(
      403,
      "PROFILE_INCOMPLETE",
      "Complete your phone number to continue.",
    );
  }
}

function toSummaryDto(
  record: WithId<PaymentDocument>,
): CustomerPaymentSummaryDto {
  return {
    id: record._id.toString(),
    requestId: record.request.toString(),
    requestNumber: record.requestNumber,
    tranId: record.tranId,
    amountPoisha: record.amountPoisha,
    currency: record.currency,
    provider: record.provider,
    providerLabel:
      PAYMENT_PROVIDER_LABELS[record.provider] ?? record.provider,
    method: record.providerMethod ?? null,
    status: record.status,
    failureCode: record.failureCode ?? null,
    verifiedAt: toIso(record.verifiedAt),
    createdAt: toIsoRequired(record.createdAt),
    updatedAt: toIsoRequired(record.updatedAt),
  };
}

function toDetailDto(
  record: WithId<PaymentDocument>,
): CustomerPaymentDetailDto {
  return {
    ...toSummaryDto(record),
    reviewReason: record.reviewReason ?? null,
    timeline: (record.timeline ?? []).map((entry) => ({
      type: entry.type,
      at: toIsoRequired(entry.at),
      message: entry.message ?? null,
    })),
  };
}

function toCheckoutDto(
  record: WithId<PaymentDocument>,
  reused: boolean,
): CustomerPaymentCheckoutDto {
  if (!record.checkoutUrl) {
    throw new Error("Payment checkout URL is missing.");
  }
  return {
    id: record._id.toString(),
    requestId: record.request.toString(),
    requestNumber: record.requestNumber,
    tranId: record.tranId,
    amountPoisha: record.amountPoisha,
    currency: record.currency,
    provider: record.provider,
    providerLabel:
      PAYMENT_PROVIDER_LABELS[record.provider] ?? record.provider,
    status: "PENDING",
    checkoutUrl: record.checkoutUrl,
    reused,
    createdAt: toIsoRequired(record.createdAt),
  };
}

function timelineEntry(
  type: PaymentTimelineType,
  at: Date,
  message: string,
): PaymentTimelineEntry {
  return { type, at, message: clipText(message, 300) };
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === 11000
  );
}

function duplicateKeyPattern(error: unknown): Record<string, unknown> {
  if (typeof error !== "object" || error === null) return {};
  const pattern = (error as { keyPattern?: unknown }).keyPattern;
  return typeof pattern === "object" && pattern !== null
    ? (pattern as Record<string, unknown>)
    : {};
}

function generateTranId(now: Date): string {
  return `BS${now.getTime().toString(36).toUpperCase()}${randomBytes(5)
    .toString("hex")
    .toUpperCase()}`;
}

function providerFields(
  outcome: VerifiedProviderOutcome,
): Record<string, string> {
  const fields: Record<string, string> = {};
  if (outcome.providerStatus) {
    fields.providerStatus = clipText(outcome.providerStatus, 80);
  }
  if (outcome.providerMethod) {
    fields.providerMethod = clipText(outcome.providerMethod, 120);
  }
  if (outcome.validationId) {
    fields.providerValidationId = clipText(outcome.validationId, 160);
  }
  if (outcome.providerBankTranId) {
    fields.providerBankTranId = clipText(outcome.providerBankTranId, 160);
  }
  return fields;
}

async function reloadAttempt(
  attemptId: ObjectId,
): Promise<WithId<PaymentDocument> | null> {
  return PaymentModel.findById(attemptId).lean<WithId<PaymentDocument> | null>();
}

async function findOwnedPaymentRecord(
  customerId: string,
  paymentId: string,
): Promise<WithId<PaymentDocument> | null> {
  if (!isObjectIdString(customerId) || !isObjectIdString(paymentId)) {
    return null;
  }
  return PaymentModel.findOne({
    _id: new ObjectId(paymentId),
    customer: new ObjectId(customerId),
  }).lean<WithId<PaymentDocument> | null>();
}

/** Customer-owned payment attempts only, newest first by default. */
export async function listCustomerPayments(params: {
  customerId: string;
  query: CustomerPaymentListQuery;
}): Promise<CustomerPaymentListResult> {
  const { customerId, query } = params;
  if (!isObjectIdString(customerId)) {
    return {
      data: [],
      meta: { page: query.page, limit: query.limit, total: 0, pages: 1 },
    };
  }

  const filter: Record<string, unknown> = {
    customer: new ObjectId(customerId),
  };
  if (query.status) filter.status = query.status;

  const search = query.q?.trim();
  if (search) {
    const regex = new RegExp(escapeRequestSearch(search), "i");
    filter.$or = [{ requestNumber: regex }, { tranId: regex }];
  }

  const direction: 1 | -1 = query.sortOrder === "asc" ? 1 : -1;
  const sort: Record<string, 1 | -1> = {
    [query.sortBy]: direction,
    _id: direction,
  };
  const skip = (query.page - 1) * query.limit;

  const [records, total] = await Promise.all([
    PaymentModel.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(query.limit)
      .lean<WithId<PaymentDocument>[]>(),
    PaymentModel.countDocuments(filter),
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

/** One own payment attempt; malformed, unknown and foreign ids all 404. */
export async function getCustomerPayment(params: {
  customerId: string;
  paymentId: string;
}): Promise<CustomerPaymentDetailDto> {
  const record = await findOwnedPaymentRecord(
    params.customerId,
    params.paymentId,
  );
  if (!record) throw paymentNotFound();
  return toDetailDto(record);
}

async function markRequestPaymentPendingOrThrow(
  requestId: ObjectId,
  customerId: ObjectId,
): Promise<void> {
  const result = await CollectionRequestModel.updateOne(
    {
      _id: requestId,
      customer: customerId,
      status: "AWAITING_PAYMENT",
      paymentStatus: { $ne: "PAID" },
    },
    { $set: { paymentStatus: "PENDING" } },
    { runValidators: true },
  );
  if (result.matchedCount === 1) return;

  const latest = await CollectionRequestModel.findById(requestId)
    .select({ status: 1, paymentStatus: 1 })
    .lean<{
      _id: ObjectId;
      status: CollectionRequestDocument["status"];
      paymentStatus: CollectionRequestDocument["paymentStatus"];
    } | null>();
  if (
    latest &&
    (latest.status === "PAID" || latest.status === "COMPLETED") &&
    latest.paymentStatus === "PAID"
  ) {
    throw paymentAlreadyPaid();
  }
  throw requestNotPayable(
    "This request changed while starting payment. Please refresh and try again.",
  );
}

async function closePendingAttemptWithoutProvider(
  attemptId: ObjectId,
  failureCode: string,
  at: Date,
): Promise<boolean> {
  const result = await PaymentModel.updateOne(
    { _id: attemptId, status: "PENDING" },
    {
      $set: {
        status: "FAILED",
        failureCode: clipText(failureCode, 80),
        reviewReason: null,
      },
      $unset: { activeKey: "" },
      $push: {
        timeline: timelineEntry(
          "FAILED",
          at,
          "Payment checkout could not be started.",
        ),
      },
    },
    { runValidators: true },
  );
  return result.modifiedCount === 1;
}

async function syncRequestPaymentFailedIfNoActive(
  requestId: ObjectId,
): Promise<void> {
  const active = await PaymentModel.exists({
    request: requestId,
    status: "PENDING",
  });
  if (active) return;
  await CollectionRequestModel.updateOne(
    {
      _id: requestId,
      status: "AWAITING_PAYMENT",
      paymentStatus: { $ne: "PAID" },
    },
    { $set: { paymentStatus: "FAILED" } },
    { runValidators: true },
  );
}

function checkoutFailureCode(error: unknown): string {
  if (error instanceof AppError) return error.code;
  return "CHECKOUT_CREATE_FAILED";
}

type ReserveAttemptResult =
  | { created: true; record: WithId<PaymentDocument> }
  | { created: false; existing: WithId<PaymentDocument> | null };

async function reservePaymentAttempt(params: {
  request: WithId<CollectionRequestDocument>;
  customerId: ObjectId;
  provider: PaymentProviderAdapter;
  amountPoisha: number;
  now: Date;
}): Promise<ReserveAttemptResult> {
  const { request, customerId, provider, amountPoisha, now } = params;
  for (let attemptIndex = 0; attemptIndex < 3; attemptIndex += 1) {
    const attemptId = new ObjectId();
    const tranId = generateTranId(now);
    try {
      const created = await PaymentModel.create({
        _id: attemptId,
        request: request._id,
        customer: customerId,
        requestNumber: request.requestNumber,
        provider: provider.id,
        tranId,
        providerSessionId: null,
        checkoutUrl: null,
        amountPoisha,
        currency: "BDT",
        status: "PENDING",
        activeKey: request._id,
        verifiedAt: null,
        providerStatus: null,
        providerValidationId: null,
        providerBankTranId: null,
        providerMethod: null,
        failureCode: null,
        reviewReason: null,
        timeline: [
          timelineEntry("CREATED", now, "Payment attempt created."),
        ],
      });
      return {
        created: true,
        record: created.toObject() as WithId<PaymentDocument>,
      };
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const pattern = duplicateKeyPattern(error);
      if ("tranId" in pattern) continue;
      const existing = await PaymentModel.findOne({
        activeKey: request._id,
        status: "PENDING",
      }).lean<WithId<PaymentDocument> | null>();
      return { created: false, existing };
    }
  }
  throw new AppError(
    503,
    "PAYMENT_ID_GENERATION_FAILED",
    "Could not start payment. Please try again.",
  );
}

/**
 * Creates or reuses a hosted checkout for an own request that is awaiting
 * payment. The server fixes the amount and currency from the saved final fee;
 * only one PENDING attempt is ever open for a request.
 */
export async function createCustomerPayment(params: {
  customer: MeResponse;
  requestId: string;
  provider: PaymentProviderAdapter;
  now?: Date;
}): Promise<CustomerPaymentCheckoutDto> {
  const { customer, requestId, provider } = params;
  const now = params.now ?? new Date();
  assertCompleteCustomer(customer);

  if (!isObjectIdString(customer.id) || !isObjectIdString(requestId)) {
    throw requestNotFound();
  }
  const customerObjectId = new ObjectId(customer.id);
  const requestObjectId = new ObjectId(requestId);

  const request = await CollectionRequestModel.findOne({
    _id: requestObjectId,
    customer: customerObjectId,
  }).lean<WithId<CollectionRequestDocument> | null>();
  if (!request) throw requestNotFound();

  if (request.paymentStatus === "PAID" || request.status === "PAID") {
    throw paymentAlreadyPaid();
  }
  if (request.status !== "AWAITING_PAYMENT") {
    throw requestNotPayable("This request is not awaiting payment.");
  }
  const amountPoisha = request.finalFeePoisha ?? null;
  if (amountPoisha === null || amountPoisha <= 0) {
    throw requestNotPayable(
      "This request has no payable final fee yet.",
    );
  }

  const needsReview = await PaymentModel.exists({
    request: requestObjectId,
    status: "NEEDS_REVIEW",
  });
  if (needsReview) throw paymentUnderReview();

  const existing = await PaymentModel.findOne({
    activeKey: requestObjectId,
    status: "PENDING",
  }).lean<WithId<PaymentDocument> | null>();

  if (existing) {
    const existingCreatedAt =
      existing.createdAt instanceof Date
        ? existing.createdAt
        : new Date(existing.createdAt);
    const ageMs = now.getTime() - existingCreatedAt.getTime();

    if (!existing.checkoutUrl) {
      if (ageMs < PAYMENT_IN_PROGRESS_STALE_MS) throw paymentInProgress();
      const closed = await closePendingAttemptWithoutProvider(
        existing._id,
        "CHECKOUT_CREATE_STALE",
        now,
      );
      if (closed) await syncRequestPaymentFailedIfNoActive(requestObjectId);
    } else if (ageMs < PAYMENT_CHECKOUT_REUSE_MS) {
      await markRequestPaymentPendingOrThrow(
        requestObjectId,
        customerObjectId,
      );
      return toCheckoutDto(existing, true);
    } else {
      let verified: VerifiedProviderOutcome | null = null;
      if (provider.isConfigured()) {
        try {
          verified = await provider.queryAttempt(existing.tranId);
        } catch (error) {
          logger.warn(
            {
              tranId: existing.tranId,
              provider: provider.id,
              errName: error instanceof Error ? error.name : typeof error,
            },
            "Payment reconciliation unavailable; keeping existing checkout",
          );
        }
      }

      if (!verified || verified.outcome === "PENDING" || verified.outcome === "UNVERIFIED") {
        await markRequestPaymentPendingOrThrow(
          requestObjectId,
          customerObjectId,
        );
        return toCheckoutDto(existing, true);
      }

      if (verified.outcome === "FAILED" || verified.outcome === "CANCELLED") {
        await applyVerifiedOutcome(existing, verified, now);
        // The attempt is now terminal; continue below to create a new one.
      } else {
        const applied = await applyVerifiedOutcome(existing, verified, now);
        if (applied.attempt.status === "SUCCESS") {
          throw paymentAlreadyPaid();
        }
        if (applied.attempt.status === "NEEDS_REVIEW") {
          throw paymentUnderReview();
        }
        if (applied.attempt.status === "PENDING") {
          await markRequestPaymentPendingOrThrow(
            requestObjectId,
            customerObjectId,
          );
          return toCheckoutDto(existing, true);
        }
      }
    }
  }

  assertPaymentProviderConfigured(provider);

  const reserved = await reservePaymentAttempt({
    request,
    customerId: customerObjectId,
    provider,
    amountPoisha,
    now,
  });
  if (!reserved.created) {
    const raced = reserved.existing;
    if (raced?.checkoutUrl) {
      await markRequestPaymentPendingOrThrow(
        requestObjectId,
        customerObjectId,
      );
      return toCheckoutDto(raced, true);
    }
    throw paymentInProgress();
  }
  const attempt = reserved.record;

  try {
    // Claim the request before calling the gateway so a request paid or
    // closed by a concurrent callback cannot open a new checkout.
    await markRequestPaymentPendingOrThrow(requestObjectId, customerObjectId);

    const checkout = await provider.createCheckout({
      attemptId: attempt._id.toString(),
      tranId: attempt.tranId,
      amountPoisha: attempt.amountPoisha,
      currency: attempt.currency,
      requestNumber: request.requestNumber,
      customer: {
        name: request.customerSnapshot.name,
        email: request.customerSnapshot.email,
        phone: request.customerSnapshot.phone,
      },
      addressLine: request.pickup.addressLine,
      city: request.serviceArea.city,
      successUrl: `${env.serverPublicUrl}/api/payments/${provider.id}/success`,
      failUrl: `${env.serverPublicUrl}/api/payments/${provider.id}/fail`,
      cancelUrl: `${env.serverPublicUrl}/api/payments/${provider.id}/cancel`,
      ipnUrl: `${env.serverPublicUrl}/api/payments/${provider.id}/ipn`,
    });

    const openedAt = new Date();
    const opened = await PaymentModel.findOneAndUpdate(
      { _id: attempt._id, status: "PENDING" },
      {
        $set: {
          providerSessionId: checkout.providerSessionId,
          checkoutUrl: checkout.checkoutUrl,
        },
        $push: {
          timeline: timelineEntry("CHECKOUT_OPENED", openedAt, "Checkout opened."),
        },
      },
      { returnDocument: "after", runValidators: true },
    ).lean<WithId<PaymentDocument> | null>();
    if (!opened) {
      throw requestNotPayable(
        "This request changed while starting payment. Please refresh and try again.",
      );
    }

    return toCheckoutDto(opened, false);
  } catch (error) {
    const failedAt = new Date();
    const closed = await closePendingAttemptWithoutProvider(
      attempt._id,
      checkoutFailureCode(error),
      failedAt,
    );
    if (closed) {
      await syncRequestPaymentFailedIfNoActive(requestObjectId);
    }
    if (error instanceof AppError) throw error;
    throw new AppError(
      502,
      "PAYMENT_PROVIDER_ERROR",
      "Could not start the payment checkout. Please try again.",
    );
  }
}

async function notifyPaymentCompleted(
  attempt: WithId<PaymentDocument>,
  request: WithId<CollectionRequestDocument>,
): Promise<void> {
  await notifyRequestEvent("PAYMENT_COMPLETED", {
    requestId: attempt.request.toString(),
    requestNumber: request.requestNumber ?? attempt.requestNumber,
    customer: {
      id: attempt.customer.toString(),
      name: request.customerSnapshot?.name ?? "Customer",
    },
    amountLabel: formatPoishaLabel(attempt.amountPoisha),
  });
}

interface EnsureRequestPaidResult {
  attempt: WithId<PaymentDocument>;
  paid: boolean;
  review: boolean;
  changed: boolean;
}

/**
 * Applies a verified success to the request idempotently. Both request
 * statuses change together with `paidAt` and a single timeline entry; the
 * customer notification is deduplicated by request+recipient.
 */
async function ensureRequestPaid(
  attempt: WithId<PaymentDocument>,
  now: Date,
): Promise<EnsureRequestPaidResult> {
  const request = await CollectionRequestModel.findById(attempt.request).lean<
    WithId<CollectionRequestDocument> | null
  >();
  if (!request) {
    const flagged = await flagSuccessAttemptNeedsReview(
      attempt,
      "REQUEST_NOT_FOUND",
      now,
      "Verified payment could not be applied because the request no longer exists.",
    );
    return { attempt: flagged, paid: false, review: true, changed: true };
  }

  const update = await CollectionRequestModel.updateOne(
    {
      _id: attempt.request,
      customer: attempt.customer,
      status: "AWAITING_PAYMENT",
      paymentStatus: { $ne: "PAID" },
      finalFeePoisha: attempt.amountPoisha,
    },
    {
      $set: {
        status: "PAID",
        paymentStatus: "PAID",
        paidAt: now,
      },
      $push: {
        timeline: {
          type: "PAYMENT_COMPLETED",
          at: now,
          byRole: "customer",
          byUser: attempt.customer,
          message: "Payment completed.",
          meta: {
            paymentId: attempt._id.toString(),
            tranId: attempt.tranId,
            provider: attempt.provider,
            amountPoisha: attempt.amountPoisha,
          },
        },
      },
    },
    { runValidators: true },
  );

  if (update.modifiedCount === 1) {
    const updatedRequest = await CollectionRequestModel.findById(attempt.request)
      .lean<WithId<CollectionRequestDocument> | null>();
    if (updatedRequest) {
      await notifyPaymentCompleted(attempt, updatedRequest);
    }
    return { attempt, paid: true, review: false, changed: true };
  }

  const latest = await CollectionRequestModel.findById(attempt.request).lean<
    WithId<CollectionRequestDocument> | null
  >();
  if (
    latest &&
    (latest.status === "PAID" || latest.status === "COMPLETED") &&
    latest.paymentStatus === "PAID"
  ) {
    // Replays converge and retry the notification idempotently.
    await notifyPaymentCompleted(attempt, latest);
    return { attempt, paid: true, review: false, changed: false };
  }

  const flagged = await flagSuccessAttemptNeedsReview(
    attempt,
    "REQUEST_NOT_PAYABLE",
    now,
    "Verified payment could not be applied because the request is not awaiting payment.",
  );
  return { attempt: flagged, paid: false, review: true, changed: true };
}

async function flagSuccessAttemptNeedsReview(
  attempt: WithId<PaymentDocument>,
  reviewReason: string,
  now: Date,
  message: string,
): Promise<WithId<PaymentDocument>> {
  const update = await PaymentModel.updateOne(
    { _id: attempt._id, status: "SUCCESS" },
    {
      $set: {
        status: "NEEDS_REVIEW",
        reviewReason: clipText(reviewReason, 120),
        failureCode: null,
      },
      $push: {
        timeline: timelineEntry("NEEDS_REVIEW", now, message),
      },
    },
    { runValidators: true },
  );
  if (update.modifiedCount === 1) {
    await syncRequestPaymentFailedIfNoActive(attempt.request);
  }
  const reloaded = await reloadAttempt(attempt._id);
  return reloaded ?? attempt;
}

async function flagAttemptNeedsReview(
  attempt: WithId<PaymentDocument>,
  reviewReason: string,
  outcome: VerifiedProviderOutcome,
  now: Date,
  message: string,
): Promise<{ attempt: WithId<PaymentDocument>; changed: boolean }> {
  if (attempt.status === "NEEDS_REVIEW") {
    return { attempt, changed: false };
  }
  if (attempt.status === "SUCCESS") {
    return { attempt, changed: false };
  }
  const update = await PaymentModel.updateOne(
    { _id: attempt._id, status: attempt.status },
    {
      $set: {
        status: "NEEDS_REVIEW",
        verifiedAt: now,
        reviewReason: clipText(reviewReason, 120),
        failureCode: null,
        ...providerFields(outcome),
      },
      $unset: { activeKey: "" },
      $push: {
        timeline: timelineEntry("NEEDS_REVIEW", now, message),
      },
    },
    { runValidators: true },
  );
  if (update.modifiedCount === 1) {
    await syncRequestPaymentFailedIfNoActive(attempt.request);
  }
  const reloaded = await reloadAttempt(attempt._id);
  return { attempt: reloaded ?? attempt, changed: update.modifiedCount === 1 };
}

function successMismatchReason(
  attempt: WithId<PaymentDocument>,
  outcome: VerifiedProviderOutcome,
): string | null {
  if (!outcome.tranId || outcome.tranId !== attempt.tranId) {
    return "TRANSACTION_MISMATCH";
  }
  if (!outcome.currency || outcome.currency.toUpperCase() !== attempt.currency) {
    return "CURRENCY_MISMATCH";
  }
  if (
    outcome.amountPoisha === null ||
    outcome.amountPoisha !== attempt.amountPoisha
  ) {
    return "AMOUNT_MISMATCH";
  }
  return null;
}

async function applySuccessOutcome(
  attempt: WithId<PaymentDocument>,
  outcome: VerifiedProviderOutcome,
  now: Date,
): Promise<{
  attempt: WithId<PaymentDocument>;
  outcome: PaymentCallbackOutcome;
  changed: boolean;
  requestPaid: boolean;
}> {
  const mismatch = successMismatchReason(attempt, outcome);
  if (mismatch) {
    if (attempt.status === "SUCCESS") {
      // Never downgrade an already verified success; converge the request.
      const ensured = await ensureRequestPaid(attempt, now);
      return {
        attempt: ensured.attempt,
        outcome: ensured.review ? "NEEDS_REVIEW" : "SUCCESS",
        changed: ensured.changed,
        requestPaid: ensured.paid,
      };
    }
    const flagged = await flagAttemptNeedsReview(
      attempt,
      mismatch,
      outcome,
      now,
      "Verified payment details did not match this attempt. Needs review.",
    );
    return {
      attempt: flagged.attempt,
      outcome: "NEEDS_REVIEW",
      changed: flagged.changed,
      requestPaid: false,
    };
  }

  if (attempt.status === "SUCCESS") {
    const ensured = await ensureRequestPaid(attempt, now);
    return {
      attempt: ensured.attempt,
      outcome: ensured.review ? "NEEDS_REVIEW" : "SUCCESS",
      changed: ensured.changed,
      requestPaid: ensured.paid,
    };
  }

  if (attempt.status === "PENDING") {
    let won: boolean;
    try {
      const update = await PaymentModel.updateOne(
        { _id: attempt._id, status: "PENDING" },
        {
          $set: {
            status: "SUCCESS",
            verifiedAt: now,
            failureCode: null,
            reviewReason: null,
            ...providerFields(outcome),
          },
          $unset: { activeKey: "" },
          $push: {
            timeline: timelineEntry(
              "SUCCESS",
              now,
              "Payment verified successfully.",
            ),
          },
        },
        { runValidators: true },
      );
      won = update.modifiedCount === 1;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      // The partial unique index on request+SUCCESS rejected a second success.
      const flagged = await flagAttemptNeedsReview(
        attempt,
        "DUPLICATE_SUCCESS_PAYMENT",
        outcome,
        now,
        "Another payment for this request was already verified. Needs review.",
      );
      return {
        attempt: flagged.attempt,
        outcome: "NEEDS_REVIEW",
        changed: flagged.changed,
        requestPaid: false,
      };
    }

    if (won) {
      const updated = await reloadAttempt(attempt._id);
      if (!updated) {
        throw new Error("Updated payment attempt could not be reloaded.");
      }
      const ensured = await ensureRequestPaid(updated, now);
      return {
        attempt: ensured.attempt,
        outcome: ensured.review ? "NEEDS_REVIEW" : "SUCCESS",
        changed: true,
        requestPaid: ensured.paid,
      };
    }

    const raced = await reloadAttempt(attempt._id);
    if (!raced) {
      throw new Error("Updated payment attempt could not be reloaded.");
    }
    if (raced.status === "PENDING") {
      return applySuccessOutcome(raced, outcome, now);
    }
    if (raced.status === "SUCCESS") {
      const ensured = await ensureRequestPaid(raced, now);
      return {
        attempt: ensured.attempt,
        outcome: ensured.review ? "NEEDS_REVIEW" : "SUCCESS",
        changed: ensured.changed,
        requestPaid: ensured.paid,
      };
    }
    const flagged = await flagAttemptNeedsReview(
      raced,
      `LATE_SUCCESS_AFTER_${raced.status}`,
      outcome,
      now,
      "Payment was reported successful after the attempt was closed. Needs review.",
    );
    return {
      attempt: flagged.attempt,
      outcome: "NEEDS_REVIEW",
      changed: flagged.changed,
      requestPaid: false,
    };
  }

  if (attempt.status === "NEEDS_REVIEW") {
    return {
      attempt,
      outcome: "NEEDS_REVIEW",
      changed: false,
      requestPaid: false,
    };
  }

  const flagged = await flagAttemptNeedsReview(
    attempt,
    `LATE_SUCCESS_AFTER_${attempt.status}`,
    outcome,
    now,
    "Payment was reported successful after the attempt was closed. Needs review.",
  );
  return {
    attempt: flagged.attempt,
    outcome: "NEEDS_REVIEW",
    changed: flagged.changed,
    requestPaid: false,
  };
}

async function applyFailureOutcome(
  attempt: WithId<PaymentDocument>,
  outcome: VerifiedProviderOutcome,
  now: Date,
): Promise<{
  attempt: WithId<PaymentDocument>;
  outcome: PaymentCallbackOutcome;
  changed: boolean;
  requestPaid: boolean;
}> {
  if (!outcome.tranId || outcome.tranId !== attempt.tranId) {
    return {
      attempt,
      outcome: "IGNORED",
      changed: false,
      requestPaid: attempt.status === "SUCCESS",
    };
  }

  const target: "FAILED" | "CANCELLED" =
    outcome.outcome === "CANCELLED" ? "CANCELLED" : "FAILED";

  if (attempt.status === "SUCCESS") {
    return {
      attempt,
      outcome: "IGNORED",
      changed: false,
      requestPaid: true,
    };
  }
  if (attempt.status !== "PENDING") {
    return {
      attempt,
      outcome:
        attempt.status === "FAILED"
          ? "FAILED"
          : attempt.status === "CANCELLED"
            ? "CANCELLED"
            : "IGNORED",
      changed: false,
      requestPaid: false,
    };
  }

  const update = await PaymentModel.updateOne(
    { _id: attempt._id, status: "PENDING" },
    {
      $set: {
        status: target,
        verifiedAt: now,
        failureCode:
          target === "FAILED"
            ? clipText(outcome.failureCode ?? "PAYMENT_FAILED", 80)
            : null,
        reviewReason: null,
        ...providerFields(outcome),
      },
      $unset: { activeKey: "" },
      $push: {
        timeline: timelineEntry(
          target,
          now,
          target === "CANCELLED"
            ? "Payment was cancelled."
            : "Payment failed. You can try again.",
        ),
      },
    },
    { runValidators: true },
  );

  if (update.modifiedCount === 1) {
    await syncRequestPaymentFailedIfNoActive(attempt.request);
    const updated = (await reloadAttempt(attempt._id)) ?? attempt;
    return {
      attempt: updated,
      outcome: target,
      changed: true,
      requestPaid: false,
    };
  }

  const raced = (await reloadAttempt(attempt._id)) ?? attempt;
  if (raced.status === "PENDING") {
    return applyFailureOutcome(raced, outcome, now);
  }
  if (raced.status === "SUCCESS") {
    return {
      attempt: raced,
      outcome: "IGNORED",
      changed: false,
      requestPaid: true,
    };
  }
  return {
    attempt: raced,
    outcome:
      raced.status === "FAILED"
        ? "FAILED"
        : raced.status === "CANCELLED"
          ? "CANCELLED"
          : "IGNORED",
    changed: false,
    requestPaid: false,
  };
}

/**
 * Applies a server-verified provider outcome to an attempt and, only for a
 * matching verified success, to its request. Safe to call repeatedly and
 * concurrently: conditional updates and unique indexes make success once.
 */
export async function applyVerifiedOutcome(
  attempt: WithId<PaymentDocument>,
  providerOutcome: VerifiedProviderOutcome,
  now: Date = new Date(),
): Promise<{
  attempt: WithId<PaymentDocument>;
  outcome: PaymentCallbackOutcome;
  changed: boolean;
  requestPaid: boolean;
}> {
  const current = (await reloadAttempt(attempt._id)) ?? attempt;
  if (
    providerOutcome.outcome === "UNVERIFIED" ||
    providerOutcome.outcome === "PENDING"
  ) {
    return {
      attempt: current,
      outcome: "IGNORED",
      changed: false,
      requestPaid: current.status === "SUCCESS",
    };
  }
  if (providerOutcome.outcome === "SUCCESS") {
    return applySuccessOutcome(current, providerOutcome, now);
  }
  return applyFailureOutcome(current, providerOutcome, now);
}

/** Looks up an attempt id by our tranId (for untrusted browser redirects). */
export async function findPaymentAttemptIdByTranId(
  tranId: string,
): Promise<string | null> {
  const trimmed = tranId.trim();
  if (!TRAN_ID_PATTERN.test(trimmed)) return null;
  const record = await PaymentModel.findOne({ tranId: trimmed })
    .select({ _id: 1 })
    .lean<{ _id: ObjectId } | null>();
  return record?._id.toString() ?? null;
}

/**
 * Handles an SSLCommerz callback/IPN. The callback body is never trusted:
 * the adapter verifies it with the gateway and only canonical verified
 * outcomes mutate state. Duplicate/parallel/late deliveries converge.
 */
export async function processPaymentCallback(params: {
  tranId: string;
  payload: Record<string, string>;
  hint: PaymentCallbackHint;
  provider: PaymentProviderAdapter;
  now?: Date;
}): Promise<PaymentCallbackResult> {
  const { tranId, payload, hint, provider } = params;
  const trimmed = tranId.trim();
  if (!TRAN_ID_PATTERN.test(trimmed)) throw paymentNotFound();

  const attempt = await PaymentModel.findOne({ tranId: trimmed }).lean<
    WithId<PaymentDocument> | null
  >();
  if (!attempt) throw paymentNotFound();

  let verified: VerifiedProviderOutcome;
  try {
    verified = await provider.verifyCallback({ hint, payload });
  } catch (error) {
    logger.warn(
      {
        tranId: trimmed,
        provider: provider.id,
        errName: error instanceof Error ? error.name : typeof error,
      },
      "Payment callback verification failed",
    );
    throw new AppError(
      502,
      "PAYMENT_VERIFICATION_UNAVAILABLE",
      "Payment verification is temporarily unavailable. Please try again.",
    );
  }

  const result = await applyVerifiedOutcome(
    attempt,
    verified,
    params.now ?? new Date(),
  );
  return {
    attempt: toDetailDto(result.attempt),
    outcome: result.outcome,
  };
}
