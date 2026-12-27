import mongoose, { Schema, model, type Model, type Types } from "mongoose";
import {
  REQUEST_MAX_GRAMS,
  REQUEST_MIN_GRAMS,
} from "../lib/request-pricing.js";

export const REQUEST_STATUSES = [
  "REQUESTED",
  "APPROVED",
  "REJECTED",
  "SCHEDULED",
  "COLLECTED",
  "AWAITING_PAYMENT",
  "PAID",
  "COMPLETED",
  "CANCELLED",
] as const;

export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const PAYMENT_STATUSES = ["UNPAID", "PENDING", "PAID", "FAILED"] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PICKUP_TIME_SLOTS = ["MORNING", "AFTERNOON", "EVENING"] as const;

export type PickupTimeSlot = (typeof PICKUP_TIME_SLOTS)[number];

export const ITEM_PROCESSING_STATUSES = ["PENDING", "PROCESSED"] as const;

export type ItemProcessingStatus = (typeof ITEM_PROCESSING_STATUSES)[number];

export const REQUEST_ACTOR_ROLES = ["customer", "operator", "admin"] as const;

export type RequestActorRole = (typeof REQUEST_ACTOR_ROLES)[number];

export const REQUEST_NUMBER_PATTERN = /^BS-\d{4}-\d{6,}$/;
export const REQUEST_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const REQUEST_MAX_ITEMS = 20;
export const REQUEST_ITEM_DESCRIPTION_MAX = 1_000;
export const REQUEST_ADDRESS_MIN = 5;
export const REQUEST_ADDRESS_MAX = 300;
export const REQUEST_INSTRUCTIONS_MAX = 1_000;
export const REQUEST_CANCEL_REASON_MAX = 500;
export const REQUEST_TIMELINE_MESSAGE_MAX = 500;
export const REQUEST_UNIT_PRICE_MAX_POISHA = 10_000_000;

export interface ImageRef {
  url: string;
  publicId: string;
}

export interface CustomerSnapshot {
  name: string;
  email: string;
  phone: string;
}

export interface RequestServiceArea {
  id: Types.ObjectId;
  name: string;
  city: string;
}

export interface RequestPickup {
  addressLine: string;
  preferredDate: string;
  preferredTimeSlot: PickupTimeSlot;
  instructions?: string | null;
}

export interface ItemCategorySnapshot {
  name: string;
  slug: string;
  image: ImageRef;
}

export interface ItemRecyclingCenterSnapshot {
  id: Types.ObjectId;
  name: string;
  address: string;
}

export interface RequestItemDocument {
  _id: Types.ObjectId;
  /** Reference to `wastecategories._id`; guards read this exact path. */
  category: Types.ObjectId;
  categorySnapshot: ItemCategorySnapshot;
  /** Saved server-side at submission; never accepted from clients. */
  unitPricePoishaPerKg: number;
  estimatedGrams: number;
  description?: string | null;
  wasteImage?: ImageRef | null;
  actualGrams?: number | null;
  recyclableGrams?: number | null;
  nonRecyclableGrams?: number | null;
  processingStatus: ItemProcessingStatus;
  recyclingCenter?: ItemRecyclingCenterSnapshot | null;
  processingNotes?: string | null;
  processedAt?: Date | null;
  processedBy?: Types.ObjectId | null;
}

export interface RequestCollection {
  proofImage?: ImageRef | null;
  notes?: string | null;
  collectedAt?: Date | null;
  collectedBy?: Types.ObjectId | null;
}

export interface RequestCancellation {
  byRole: RequestActorRole;
  byUser: Types.ObjectId;
  reason?: string | null;
  at: Date;
}

/**
 * Operator-confirmed pickup schedule. Created when an assigned operator first
 * saves a schedule (APPROVED → SCHEDULED) and updated in place on reschedule.
 */
export interface RequestSchedule {
  pickupDate: string;
  timeSlot: PickupTimeSlot;
  scheduledAt: Date;
  scheduledBy?: Types.ObjectId | null;
  updatedAt: Date;
  updatedBy?: Types.ObjectId | null;
}

export interface RequestTimelineEntry {
  type: string;
  at: Date;
  byRole?: RequestActorRole | null;
  byUser?: Types.ObjectId | null;
  message?: string | null;
  meta?: Record<string, unknown> | null;
}

export interface CollectionRequestDocument {
  requestNumber: string;
  customer: Types.ObjectId;
  customerSnapshot: CustomerSnapshot;
  serviceArea: RequestServiceArea;
  pickup: RequestPickup;
  items: RequestItemDocument[];
  operator?: Types.ObjectId | null;
  assignedAt?: Date | null;
  assignedBy?: Types.ObjectId | null;
  schedule?: RequestSchedule | null;
  status: RequestStatus;
  paymentStatus: PaymentStatus;
  estimatedFeePoisha: number;
  finalFeePoisha?: number | null;
  collection?: RequestCollection | null;
  rejectionReason?: string | null;
  rejectedAt?: Date | null;
  cancellation?: RequestCancellation | null;
  paidAt?: Date | null;
  completedAt?: Date | null;
  timeline: RequestTimelineEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const imageRefSchema = new Schema<ImageRef>(
  {
    url: { type: String, required: true, trim: true, maxlength: 2048 },
    publicId: { type: String, required: true, trim: true, maxlength: 128 },
  },
  { _id: false },
);

const customerSnapshotSchema = new Schema<CustomerSnapshot>(
  {
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 3,
      maxlength: 320,
    },
    phone: { type: String, required: true, trim: true, minlength: 1, maxlength: 20 },
  },
  { _id: false },
);

const serviceAreaSchema = new Schema<RequestServiceArea>(
  {
    id: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    city: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
  },
  { _id: false },
);

const pickupSchema = new Schema<RequestPickup>(
  {
    addressLine: {
      type: String,
      required: true,
      trim: true,
      minlength: REQUEST_ADDRESS_MIN,
      maxlength: REQUEST_ADDRESS_MAX,
    },
    preferredDate: {
      type: String,
      required: true,
      match: REQUEST_DATE_ONLY_PATTERN,
    },
    preferredTimeSlot: {
      type: String,
      required: true,
      enum: PICKUP_TIME_SLOTS,
    },
    instructions: {
      type: String,
      trim: true,
      maxlength: REQUEST_INSTRUCTIONS_MAX,
      default: null,
    },
  },
  { _id: false },
);

function wholeNumberRange(min: number, max: number, label: string) {
  return {
    validator: (value: number) =>
      Number.isInteger(value) && value >= min && value <= max,
    message: `${label} must be an integer between ${min} and ${max}`,
  };
}

const categorySnapshotSchema = new Schema<ItemCategorySnapshot>(
  {
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 80 },
    slug: { type: String, required: true, trim: true, minlength: 1, maxlength: 80 },
    image: { type: imageRefSchema, required: true },
  },
  { _id: false },
);

const itemRecyclingCenterSchema = new Schema<ItemRecyclingCenterSnapshot>(
  {
    id: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
  },
  { _id: false },
);

const requestItemSchema = new Schema<RequestItemDocument>({
  category: { type: Schema.Types.ObjectId, required: true },
  categorySnapshot: { type: categorySnapshotSchema, required: true },
  unitPricePoishaPerKg: {
    type: Number,
    required: true,
    validate: wholeNumberRange(
      1,
      REQUEST_UNIT_PRICE_MAX_POISHA,
      "Saved unit price",
    ),
  },
  estimatedGrams: {
    type: Number,
    required: true,
    validate: wholeNumberRange(
      REQUEST_MIN_GRAMS,
      REQUEST_MAX_GRAMS,
      "Estimated grams",
    ),
  },
  description: {
    type: String,
    trim: true,
    maxlength: REQUEST_ITEM_DESCRIPTION_MAX,
    default: null,
  },
  wasteImage: { type: imageRefSchema, default: null },
  actualGrams: {
    type: Number,
    default: null,
    validate: {
      validator: (value: number | null) =>
        value === null ||
        (Number.isInteger(value) &&
          value >= REQUEST_MIN_GRAMS &&
          value <= REQUEST_MAX_GRAMS),
      message: `Actual grams must be an integer between ${REQUEST_MIN_GRAMS} and ${REQUEST_MAX_GRAMS}`,
    },
  },
  recyclableGrams: {
    type: Number,
    default: null,
    validate: {
      validator: (value: number | null) =>
        value === null ||
        (Number.isInteger(value) && value >= 0 && value <= REQUEST_MAX_GRAMS),
      message: "Recyclable grams must be a non-negative integer within limits",
    },
  },
  nonRecyclableGrams: {
    type: Number,
    default: null,
    validate: {
      validator: (value: number | null) =>
        value === null ||
        (Number.isInteger(value) && value >= 0 && value <= REQUEST_MAX_GRAMS),
      message:
        "Non-recyclable grams must be a non-negative integer within limits",
    },
  },
  processingStatus: {
    type: String,
    required: true,
    enum: ITEM_PROCESSING_STATUSES,
    default: "PENDING",
  },
  recyclingCenter: { type: itemRecyclingCenterSchema, default: null },
  processingNotes: {
    type: String,
    trim: true,
    maxlength: 1_000,
    default: null,
  },
  processedAt: { type: Date, default: null },
  processedBy: { type: Schema.Types.ObjectId, default: null },
});

const collectionSchema = new Schema<RequestCollection>(
  {
    proofImage: { type: imageRefSchema, default: null },
    notes: { type: String, trim: true, maxlength: 1_000, default: null },
    collectedAt: { type: Date, default: null },
    collectedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { _id: false },
);

const cancellationSchema = new Schema<RequestCancellation>(
  {
    byRole: { type: String, required: true, enum: REQUEST_ACTOR_ROLES },
    byUser: { type: Schema.Types.ObjectId, required: true },
    reason: {
      type: String,
      trim: true,
      maxlength: REQUEST_CANCEL_REASON_MAX,
      default: null,
    },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const scheduleSchema = new Schema<RequestSchedule>(
  {
    pickupDate: {
      type: String,
      required: true,
      match: REQUEST_DATE_ONLY_PATTERN,
    },
    timeSlot: { type: String, required: true, enum: PICKUP_TIME_SLOTS },
    scheduledAt: { type: Date, required: true },
    scheduledBy: { type: Schema.Types.ObjectId, default: null },
    updatedAt: { type: Date, required: true },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { _id: false },
);

const timelineEntrySchema = new Schema<RequestTimelineEntry>(
  {
    type: { type: String, required: true, trim: true, minlength: 1, maxlength: 60 },
    at: { type: Date, required: true },
    byRole: { type: String, enum: REQUEST_ACTOR_ROLES, default: null },
    byUser: { type: Schema.Types.ObjectId, default: null },
    message: {
      type: String,
      trim: true,
      maxlength: REQUEST_TIMELINE_MESSAGE_MAX,
      default: null,
    },
    meta: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const collectionRequestSchema = new Schema<CollectionRequestDocument>(
  {
    requestNumber: {
      type: String,
      required: true,
      trim: true,
      match: REQUEST_NUMBER_PATTERN,
    },
    customer: { type: Schema.Types.ObjectId, required: true, ref: "User" },
    customerSnapshot: { type: customerSnapshotSchema, required: true },
    serviceArea: { type: serviceAreaSchema, required: true },
    pickup: { type: pickupSchema, required: true },
    items: {
      type: [requestItemSchema],
      required: true,
      validate: {
        validator: (items: RequestItemDocument[]) =>
          items.length >= 1 && items.length <= REQUEST_MAX_ITEMS,
        message: `A request must contain between 1 and ${REQUEST_MAX_ITEMS} items`,
      },
    },
    operator: { type: Schema.Types.ObjectId, ref: "User", default: null },
    assignedAt: { type: Date, default: null },
    assignedBy: { type: Schema.Types.ObjectId, default: null },
    schedule: { type: scheduleSchema, default: null },
    status: { type: String, required: true, enum: REQUEST_STATUSES },
    paymentStatus: { type: String, required: true, enum: PAYMENT_STATUSES },
    estimatedFeePoisha: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isSafeInteger,
        message: "Estimated fee must be an integer number of poisha",
      },
    },
    finalFeePoisha: {
      type: Number,
      default: null,
      validate: {
        validator: (value: number | null) =>
          value === null || (Number.isSafeInteger(value) && value >= 0),
        message: "Final fee must be null or a non-negative integer of poisha",
      },
    },
    collection: { type: collectionSchema, default: null },
    rejectionReason: { type: String, trim: true, maxlength: 1_000, default: null },
    rejectedAt: { type: Date, default: null },
    cancellation: { type: cancellationSchema, default: null },
    paidAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    timeline: {
      type: [timelineEntrySchema],
      required: true,
      validate: {
        validator: (timeline: RequestTimelineEntry[]) => timeline.length >= 1,
        message: "A request timeline must contain at least the creation event",
      },
    },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "collectionrequests",
    versionKey: false,
    // `collection` is a planned business field (proof image/notes/timestamp).
    suppressReservedKeysWarning: true,
  },
);

collectionRequestSchema.index({ requestNumber: 1 }, { unique: true });
collectionRequestSchema.index({ customer: 1, createdAt: -1, _id: -1 });
collectionRequestSchema.index({ customer: 1, status: 1, "pickup.preferredDate": 1 });
collectionRequestSchema.index({ operator: 1, status: 1, createdAt: -1 });
collectionRequestSchema.index({ operator: 1, createdAt: -1, _id: -1 });
collectionRequestSchema.index({ operator: 1, "pickup.preferredDate": 1, _id: -1 });
collectionRequestSchema.index({ status: 1, createdAt: -1 });
collectionRequestSchema.index({ paymentStatus: 1, createdAt: -1 });
collectionRequestSchema.index({ "serviceArea.id": 1, createdAt: -1 });
// Referenced-row delete guards in admin categories/locations read these paths.
collectionRequestSchema.index({ "items.category": 1 });
collectionRequestSchema.index({ "items.recyclingCenter.id": 1 });

export const CollectionRequestModel: Model<CollectionRequestDocument> =
  (mongoose.models.CollectionRequest as
    | Model<CollectionRequestDocument>
    | undefined) ??
  model<CollectionRequestDocument>(
    "CollectionRequest",
    collectionRequestSchema,
    "collectionrequests",
  );
