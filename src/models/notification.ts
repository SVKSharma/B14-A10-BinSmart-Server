import mongoose, { Schema, model, type Model, type Types } from "mongoose";

/**
 * Notification types cover every request-lifecycle update from the product
 * plan plus one platform welcome/system message. Later business services
 * write through `notify()` in `src/services/notifications.ts`.
 */
export const NOTIFICATION_TYPES = [
  "REQUEST_CREATED",
  "REQUEST_APPROVED",
  "REQUEST_REJECTED",
  "REQUEST_CANCELLED",
  "REQUEST_ASSIGNED",
  "REQUEST_REASSIGNED",
  "PICKUP_SCHEDULED",
  "PICKUP_RESCHEDULED",
  "WASTE_COLLECTED",
  "FINAL_FEE_CONFIRMED",
  "PAYMENT_COMPLETED",
  "RECYCLING_COMPLETED",
  "REQUEST_COMPLETED",
  "SYSTEM",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NotificationDocument {
  /** Recipient. Every query must scope by this field. */
  user: Types.ObjectId;
  type: NotificationType;
  title: string;
  body: string;
  /** Safe internal app path, or null when the notification has no target. */
  link: string | null;
  readAt: Date | null;
  /** Deterministic per event+request+recipient so retries never duplicate. */
  dedupeKey: string;
  createdAt: Date;
  updatedAt: Date;
}

const notificationSchema = new Schema<NotificationDocument>(
  {
    user: { type: Schema.Types.ObjectId, required: true, ref: "User" },
    type: { type: String, required: true, enum: NOTIFICATION_TYPES },
    title: { type: String, required: true, trim: true, minlength: 1, maxlength: 140 },
    body: { type: String, required: true, trim: true, minlength: 1, maxlength: 500 },
    link: { type: String, default: null, maxlength: 2048 },
    readAt: { type: Date, default: null },
    dedupeKey: { type: String, required: true, trim: true, minlength: 1, maxlength: 200 },
  },
  {
    timestamps: true,
    strict: "throw",
    collection: "notifications",
    versionKey: false,
  },
);

notificationSchema.index({ dedupeKey: 1 }, { unique: true });
notificationSchema.index({ user: 1, createdAt: -1, _id: -1 });
notificationSchema.index({ user: 1, readAt: 1, createdAt: -1 });

export const NotificationModel: Model<NotificationDocument> =
  (mongoose.models.Notification as Model<NotificationDocument> | undefined) ??
  model<NotificationDocument>("Notification", notificationSchema, "notifications");
