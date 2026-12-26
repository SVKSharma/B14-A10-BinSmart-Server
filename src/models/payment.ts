import mongoose, { Schema, model, type Model, type Types } from "mongoose";

/**
 * One document per checkout attempt. A request can have many attempts over
 * time (failed/cancelled retries), at most one PENDING attempt (partial unique
 * index on activeKey) and at most one SUCCESS attempt (partial unique index on
 * request). Gateway internals and raw payloads are never stored here.
 */
export const PAYMENT_PROVIDERS = ["sslcommerz", "stripe"] as const;

export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export const PAYMENT_CURRENCIES = ["BDT"] as const;

export type PaymentCurrency = (typeof PAYMENT_CURRENCIES)[number];

export const PAYMENT_ATTEMPT_STATUSES = [
  "PENDING",
  "SUCCESS",
  "FAILED",
  "CANCELLED",
  "NEEDS_REVIEW",
] as const;

export type PaymentAttemptStatus =
  (typeof PAYMENT_ATTEMPT_STATUSES)[number];

export const PAYMENT_TIMELINE_TYPES = [
  "CREATED",
  "CHECKOUT_OPENED",
  "SUCCESS",
  "FAILED",
  "CANCELLED",
  "NEEDS_REVIEW",
] as const;

export type PaymentTimelineType = (typeof PAYMENT_TIMELINE_TYPES)[number];

export interface PaymentTimelineEntry {
  type: PaymentTimelineType;
  at: Date;
  message?: string | null;
}

export interface PaymentDocument {
  request: Types.ObjectId;
  customer: Types.ObjectId;
  /** Immutable snapshot for list/search without a join. */
  requestNumber: string;
  provider: PaymentProvider;
  /** Our unique transaction id sent to the gateway as `tran_id`. */
  tranId: string;
  /** Gateway session key (never exposed to clients). */
  providerSessionId: string | null;
  /** Hosted checkout URL (only returned by the pay endpoint, never listed). */
  checkoutUrl: string | null;
  amountPoisha: number;
  currency: PaymentCurrency;
  status: PaymentAttemptStatus;
  /** Set only while PENDING; unique while PENDING. Unset on terminal states. */
  activeKey?: Types.ObjectId | null;
  verifiedAt: Date | null;
  /** Allowlisted provider fields only (never raw payloads or card data). */
  providerStatus: string | null;
  providerValidationId: string | null;
  providerBankTranId: string | null;
  providerMethod: string | null;
  failureCode: string | null;
  reviewReason: string | null;
  timeline: PaymentTimelineEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const paymentTimelineSchema = new Schema<PaymentTimelineEntry>(
  {
    type: { type: String, required: true, enum: PAYMENT_TIMELINE_TYPES },
    at: { type: Date, required: true },
    message: { type: String, trim: true, maxlength: 300, default: null },
  },
  { _id: false },
);

const paymentSchema = new Schema<PaymentDocument>(
  {
    request: {
      type: Schema.Types.ObjectId,
      required: true,
      ref: "CollectionRequest",
    },
    customer: { type: Schema.Types.ObjectId, required: true, ref: "User" },
    requestNumber: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 40,
    },
    provider: {
      type: String,
      required: true,
      enum: PAYMENT_PROVIDERS,
    },
    tranId: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 64,
      match: /^[A-Za-z0-9_-]+$/,
    },
    providerSessionId: {
      type: String,
      trim: true,
      maxlength: 512,
      default: null,
    },
    checkoutUrl: {
      type: String,
      trim: true,
      maxlength: 2048,
      default: null,
    },
    amountPoisha: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: "Payment amount must be a positive integer of poisha",
      },
    },
    currency: {
      type: String,
      required: true,
      enum: PAYMENT_CURRENCIES,
      default: "BDT",
    },
    status: {
      type: String,
      required: true,
      enum: PAYMENT_ATTEMPT_STATUSES,
    },
    activeKey: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    verifiedAt: { type: Date, default: null },
    providerStatus: {
      type: String,
      trim: true,
      maxlength: 80,
      default: null,
    },
    providerValidationId: {
      type: String,
      trim: true,
      maxlength: 160,
      default: null,
    },
    providerBankTranId: {
      type: String,
      trim: true,
      maxlength: 160,
      default: null,
    },
    providerMethod: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    failureCode: {
      type: String,
      trim: true,
      maxlength: 80,
      default: null,
    },
    reviewReason: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    timeline: {
      type: [paymentTimelineSchema],
      required: true,
      validate: {
        validator: (timeline: PaymentTimelineEntry[]) =>
          timeline.length >= 1 && timeline.length <= 100,
        message: "A payment attempt timeline must contain 1 to 100 entries",
      },
    },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "payments",
    versionKey: false,
  },
);

paymentSchema.index({ tranId: 1 }, { unique: true });
// At most one open (PENDING) attempt per request.
paymentSchema.index(
  { activeKey: 1 },
  { unique: true, partialFilterExpression: { status: "PENDING" } },
);
// At most one successful payment per collection request.
paymentSchema.index(
  { request: 1 },
  { unique: true, partialFilterExpression: { status: "SUCCESS" } },
);
paymentSchema.index({ customer: 1, createdAt: -1, _id: -1 });
paymentSchema.index({ request: 1, createdAt: -1, _id: -1 });
paymentSchema.index({ status: 1, createdAt: -1 });

export const PaymentModel: Model<PaymentDocument> =
  (mongoose.models.Payment as Model<PaymentDocument> | undefined) ??
  model<PaymentDocument>("Payment", paymentSchema, "payments");
