import { ObjectId } from "mongodb";
import { z } from "zod";
import { logger } from "../config/logger.js";
import { AppError } from "../lib/errors.js";
import {
  NotificationModel,
  NOTIFICATION_TYPES,
  type NotificationDocument,
  type NotificationType,
} from "../models/notification.js";

export const NOTIFICATIONS_DEFAULT_LIMIT = 10;
export const NOTIFICATIONS_MAX_LIMIT = 50;
export const NOTIFICATION_TITLE_MAX = 140;
export const NOTIFICATION_BODY_MAX = 500;
export const NOTIFICATION_LINK_MAX = 2048;
export const NOTIFICATION_DEDUPE_KEY_MAX = 200;

export type NotificationRecord = NotificationDocument & { _id: ObjectId };

export interface NotificationDto {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationListMeta {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface NotificationListResult {
  data: NotificationDto[];
  meta: NotificationListMeta;
}

export interface CreateNotificationInput {
  /** Recipient user id (24-hex ObjectId). */
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  /** Internal app path (starts with `/`), or null/omitted for none. */
  link?: string | null;
  /** Deterministic event+request+recipient key; unique across the collection. */
  dedupeKey: string;
}

export interface DeliverNotificationResult {
  notification: NotificationDto;
  /** False when a notification with the same dedupeKey already existed. */
  created: boolean;
  alreadyExisted: boolean;
}

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const INTERNAL_ORIGIN = "https://binsmart.invalid";

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Internal path only: rejects external URLs, protocol-relative paths, backslashes, control chars and `/api/*`. */
export const notificationLinkSchema = z
  .string()
  .trim()
  .min(1, "Link cannot be empty.")
  .max(NOTIFICATION_LINK_MAX, "Link is too long.")
  .refine((value) => {
    if (!value.startsWith("/") || value.startsWith("//")) return false;
    if (hasControlChar(value) || value.includes("\\")) return false;
    try {
      const parsed = new URL(value, INTERNAL_ORIGIN);
      if (parsed.origin !== INTERNAL_ORIGIN) return false;
      if (parsed.pathname === "/api" || parsed.pathname.startsWith("/api/")) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }, "Link must be an internal app path.");

const createNotificationSchema = z.object({
  userId: z.string().regex(OBJECT_ID_PATTERN, "Invalid recipient id."),
  type: z.enum(NOTIFICATION_TYPES),
  title: z
    .string()
    .trim()
    .min(1, "Title is required.")
    .max(NOTIFICATION_TITLE_MAX, "Title is too long."),
  body: z
    .string()
    .trim()
    .min(1, "Body is required.")
    .max(NOTIFICATION_BODY_MAX, "Body is too long."),
  link: notificationLinkSchema.nullable().optional(),
  dedupeKey: z
    .string()
    .trim()
    .min(1, "Dedupe key is required.")
    .max(NOTIFICATION_DEDUPE_KEY_MAX, "Dedupe key is too long."),
});

/**
 * Deterministic dedupe key for request-lifecycle notifications: event + request
 * + recipient. Retrying the same business event converges on the same row.
 */
export function notificationDedupeKey(input: {
  type: NotificationType;
  requestId: string;
  userId: string;
}): string {
  if (!input.type || !input.requestId || !input.userId) {
    throw new Error("Notification dedupe key parts are required.");
  }
  return `${input.type}:${input.requestId}:${input.userId}`;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toNotificationDto(record: NotificationRecord): NotificationDto {
  return {
    id: record._id.toString(),
    type: record.type,
    title: record.title,
    body: record.body,
    link: record.link ?? null,
    readAt: record.readAt ? toIso(record.readAt) : null,
    createdAt: toIso(record.createdAt),
  };
}

function toUserObjectId(userId: string): ObjectId {
  if (!OBJECT_ID_PATTERN.test(userId)) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return new ObjectId(userId);
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === 11000
  );
}

function notificationNotFound(): AppError {
  return new AppError(404, "NOTIFICATION_NOT_FOUND", "Notification not found.");
}

/**
 * Inserts one notification unless its dedupeKey already exists. Returns the
 * stored row either way, so callers can treat retries as success. Validation
 * and database errors propagate; business services call `notify()` instead,
 * which never throws and only logs failures.
 */
export async function deliverNotification(
  input: CreateNotificationInput,
): Promise<DeliverNotificationResult> {
  const data = createNotificationSchema.parse(input);

  const existing = await NotificationModel.findOne({
    dedupeKey: data.dedupeKey,
  }).lean<NotificationRecord | null>();
  if (existing) {
    return {
      notification: toNotificationDto(existing),
      created: false,
      alreadyExisted: true,
    };
  }

  try {
    const created = await NotificationModel.create({
      user: new ObjectId(data.userId),
      type: data.type,
      title: data.title,
      body: data.body,
      link: data.link ?? null,
      readAt: null,
      dedupeKey: data.dedupeKey,
    });
    return {
      notification: toNotificationDto(created.toObject() as NotificationRecord),
      created: true,
      alreadyExisted: false,
    };
  } catch (error) {
    // A concurrent delivery with the same dedupeKey may have won the unique
    // index race; converge on the stored row instead of failing the event.
    if (isDuplicateKeyError(error)) {
      const raced = await NotificationModel.findOne({
        dedupeKey: data.dedupeKey,
      }).lean<NotificationRecord | null>();
      if (raced) {
        return {
          notification: toNotificationDto(raced),
          created: false,
          alreadyExisted: true,
        };
      }
    }
    throw error;
  }
}

/**
 * Single notification helper for business services. Must be called after the
 * business state change; failures are logged with the dedupe key for retry and
 * never propagate, so a notification outage can never roll back a request,
 * payment or collection. Safe to call repeatedly with the same dedupeKey.
 */
export async function notify(
  input: CreateNotificationInput,
): Promise<NotificationDto | null> {
  try {
    const result = await deliverNotification(input);
    return result.notification;
  } catch (error) {
    logger.warn(
      {
        type: typeof input === "object" && input !== null ? input.type : undefined,
        dedupeKey:
          typeof input === "object" && input !== null ? input.dedupeKey : undefined,
        userId:
          typeof input === "object" && input !== null ? input.userId : undefined,
        errName: error instanceof Error ? error.name : typeof error,
      },
      "Notification delivery failed; business change was kept",
    );
    return null;
  }
}

/** Delivers several notifications independently; one failure never blocks the rest. */
export async function notifyMany(
  inputs: CreateNotificationInput[],
): Promise<Array<NotificationDto | null>> {
  return Promise.all(inputs.map((input) => notify(input)));
}

export interface ListNotificationsOptions {
  userId: string;
  page: number;
  limit: number;
  unread?: boolean;
}

/**
 * Caller-scoped, newest-first list with server-side pagination. The user
 * filter is always applied, so another account's rows can never leak in.
 */
export async function listNotifications(
  input: ListNotificationsOptions,
): Promise<NotificationListResult> {
  const user = toUserObjectId(input.userId);
  const filter: Record<string, unknown> = { user };
  if (input.unread) filter.readAt = null;

  const skip = (input.page - 1) * input.limit;
  const [records, total] = await Promise.all([
    NotificationModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(input.limit)
      .lean<NotificationRecord[]>(),
    NotificationModel.countDocuments(filter),
  ]);

  return {
    data: records.map(toNotificationDto),
    meta: {
      page: input.page,
      limit: input.limit,
      total,
      pages: Math.max(1, Math.ceil(total / input.limit)),
    },
  };
}

export async function getUnreadNotificationCount(userId: string): Promise<number> {
  return NotificationModel.countDocuments({
    user: toUserObjectId(userId),
    readAt: null,
  });
}

/**
 * Marks one notification read for its owner. Unknown, malformed or foreign ids
 * are indistinguishable (404). Re-marking an already-read row is idempotent and
 * keeps the original read timestamp.
 */
export async function markNotificationRead(input: {
  userId: string;
  notificationId: string;
}): Promise<NotificationDto> {
  const user = toUserObjectId(input.userId);
  if (!OBJECT_ID_PATTERN.test(input.notificationId)) {
    throw notificationNotFound();
  }
  const id = new ObjectId(input.notificationId);

  const existing = await NotificationModel.findOne({ _id: id, user }).lean<
    NotificationRecord | null
  >();
  if (!existing) throw notificationNotFound();
  if (existing.readAt) return toNotificationDto(existing);

  const updated = await NotificationModel.findOneAndUpdate(
    { _id: id, user, readAt: null },
    { $set: { readAt: new Date() } },
    { returnDocument: "after" },
  ).lean<NotificationRecord | null>();
  if (updated) return toNotificationDto(updated);

  // A concurrent mark-read or delete won the race; re-read to converge.
  const refreshed = await NotificationModel.findOne({ _id: id, user }).lean<
    NotificationRecord | null
  >();
  if (!refreshed) throw notificationNotFound();
  return toNotificationDto(refreshed);
}

/**
 * Marks all unread notifications for the caller as read in one update. Returns
 * how many rows changed plus the caller's remaining unread count.
 */
export async function markAllNotificationsRead(userId: string): Promise<{
  updated: number;
  unreadCount: number;
}> {
  const user = toUserObjectId(userId);
  const result = await NotificationModel.updateMany(
    { user, readAt: null },
    { $set: { readAt: new Date() } },
  );
  const unreadCount = await getUnreadNotificationCount(userId);
  return { updated: result.modifiedCount, unreadCount };
}

/* -------------------------------------------------------------------------
 * Request-lifecycle events
 *
 * Business services (requests, admin review, scheduling, collection, payments,
 * recycling) call `notifyRequestEvent(type, context)` after their conditional
 * database update succeeds. This module owns the recipient rules from the
 * product plan, the role-specific link and copy, and the dedupe key, so a
 * retried action converges on the same rows and never needs bespoke logic.
 * ---------------------------------------------------------------------- */

export const REQUEST_NOTIFICATION_TYPES = [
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
] as const satisfies readonly NotificationType[];

export type RequestNotificationType = (typeof REQUEST_NOTIFICATION_TYPES)[number];

export type NotificationActorRole = "customer" | "operator" | "admin";

export interface RequestNotificationPerson {
  id: string;
  name: string;
}

export interface RequestNotificationContext {
  /** Request ObjectId (24-hex). Used in the link and dedupe key. */
  requestId: string;
  /** Human request number shown in notification copy (e.g. BS-2026-000001). */
  requestNumber: string;
  customer: RequestNotificationPerson;
  /** Currently assigned operator, when there is one. */
  operator?: RequestNotificationPerson | null;
  /** Operator being replaced on a reassignment. */
  previousOperator?: RequestNotificationPerson | null;
  /** Every admin account; only used by REQUEST_CREATED. */
  adminIds?: readonly string[];
  /** Who performed the action. Never notified about their own action. */
  actorId?: string;
  actorRole?: NotificationActorRole;
  /** Rejection/cancellation reason; truncated to fit the body limit. */
  reason?: string;
  /** Human pickup schedule, e.g. "28 Dec 2026, Morning (08:00–12:00)". */
  scheduleLabel?: string;
  /**
   * Optional suffix that makes the dedupe key unique per business occurrence
   * for repeatable events such as reschedules, while retries of the same
   * occurrence (same discriminator) still converge on one row.
   */
  dedupeDiscriminator?: string;
  /** Formatted payment amount, e.g. "৳ 1,250.00". */
  amountLabel?: string;
}

export interface NotificationRecipient {
  userId: string;
  role: NotificationActorRole;
}

export interface PlannedNotification {
  recipient: NotificationRecipient;
  input: CreateNotificationInput;
}

const REQUEST_LINKS: Record<NotificationActorRole, (requestId: string) => string> = {
  customer: (requestId) => `/dashboard/requests/${requestId}`,
  operator: (requestId) => `/operator/requests/${requestId}`,
  admin: (requestId) => `/admin/requests/${requestId}`,
};

/**
 * Recipient matrix from the product plan:
 * - new request → every admin
 * - approved → customer + assigned operator
 * - rejected → customer
 * - cancelled → customer + assigned operator (admins are never included)
 * - assigned → assigned operator
 * - reassigned → customer + new operator + previous operator
 * - scheduled / rescheduled / collected / payment completed / recycling
 *   completed / request completed → customer
 * The actor is always removed so nobody is notified about their own action.
 */
export function notificationEventRecipients(
  type: RequestNotificationType,
  context: RequestNotificationContext,
): NotificationRecipient[] {
  const recipients: NotificationRecipient[] = [];
  const seen = new Set<string>();
  const add = (userId: string | null | undefined, role: NotificationActorRole) => {
    if (!userId || seen.has(userId)) return;
    seen.add(userId);
    recipients.push({ userId, role });
  };

  switch (type) {
    case "REQUEST_CREATED":
      for (const adminId of context.adminIds ?? []) add(adminId, "admin");
      break;
    case "REQUEST_APPROVED":
      add(context.customer?.id, "customer");
      add(context.operator?.id, "operator");
      break;
    case "REQUEST_REJECTED":
      add(context.customer?.id, "customer");
      break;
    case "REQUEST_CANCELLED":
      add(context.customer?.id, "customer");
      add(context.operator?.id, "operator");
      break;
    case "REQUEST_ASSIGNED":
      add(context.operator?.id, "operator");
      break;
    case "REQUEST_REASSIGNED":
      add(context.customer?.id, "customer");
      add(context.operator?.id, "operator");
      add(context.previousOperator?.id, "operator");
      break;
    case "PICKUP_SCHEDULED":
    case "PICKUP_RESCHEDULED":
    case "WASTE_COLLECTED":
    case "FINAL_FEE_CONFIRMED":
    case "PAYMENT_COMPLETED":
    case "RECYCLING_COMPLETED":
    case "REQUEST_COMPLETED":
      add(context.customer?.id, "customer");
      break;
  }

  return recipients.filter((recipient) => recipient.userId !== context.actorId);
}

function clip(value: string | null | undefined, max: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function buildRequestCopy(
  type: RequestNotificationType,
  recipient: NotificationRecipient,
  context: RequestNotificationContext,
): { title: string; body: string } {
  const number = clip(context.requestNumber, 40) || "Your pickup request";
  const customerName = clip(context.customer?.name, 80) || "A customer";
  const operatorName = clip(context.operator?.name, 80) || "your collector";
  const reason = clip(context.reason, 220);
  const schedule = clip(context.scheduleLabel, 120);
  const amount = clip(context.amountLabel, 40);
  const reasonSuffix = reason ? ` Reason: ${reason}` : "";

  switch (type) {
    case "REQUEST_CREATED":
      return {
        title: "New pickup request",
        body: `${customerName} submitted ${number} for collection. Review it and assign an operator.`,
      };
    case "REQUEST_APPROVED":
      if (recipient.role === "operator") {
        return {
          title: "New pickup assigned",
          body: `${number} for ${customerName} was assigned to you. Schedule the pickup when ready.`,
        };
      }
      return {
        title: "Your pickup request was approved",
        body: context.operator?.name
          ? `${number} was approved and assigned to ${operatorName}. We'll let you know when a pickup is scheduled.`
          : `${number} was approved. We'll let you know when a pickup is scheduled.`,
      };
    case "REQUEST_REJECTED":
      return {
        title: "Your pickup request was rejected",
        body: `${number} was rejected.${reasonSuffix}`,
      };
    case "REQUEST_CANCELLED":
      return recipient.role === "operator"
        ? {
            title: "A pickup was cancelled",
            body: `${number} for ${customerName} was cancelled.${reasonSuffix}`,
          }
        : {
            title: "Your pickup request was cancelled",
            body: `${number} was cancelled.${reasonSuffix}`,
          };
    case "REQUEST_ASSIGNED":
      return {
        title: "New pickup assigned",
        body: `${number} for ${customerName} was assigned to you. Schedule the pickup when ready.`,
      };
    case "REQUEST_REASSIGNED":
      if (recipient.role === "operator") {
        if (context.previousOperator?.id === recipient.userId) {
          return {
            title: "Pickup reassigned",
            body: `${number} for ${customerName} is no longer assigned to you.`,
          };
        }
        return {
          title: "Pickup reassigned to you",
          body: `${number} for ${customerName} is now assigned to you. Review it and schedule the pickup.`,
        };
      }
      return {
        title: "Your pickup was reassigned",
        body: context.operator?.name
          ? `${number} is now assigned to ${operatorName}. We'll let you know when the pickup is scheduled.`
          : `${number} was reassigned to a new operator.`,
      };
    case "PICKUP_SCHEDULED":
      return {
        title: "Pickup scheduled",
        body: schedule
          ? `${number} is scheduled for ${schedule}.`
          : `${number} has been scheduled for pickup.`,
      };
    case "PICKUP_RESCHEDULED":
      return {
        title: "Pickup rescheduled",
        body: schedule
          ? `${number} has been rescheduled for ${schedule}.`
          : `${number} has been rescheduled.`,
      };
    case "WASTE_COLLECTED":
      return {
        title: "Waste collected",
        body: `${number} has been collected. We'll confirm the final fee before payment.`,
      };
    case "FINAL_FEE_CONFIRMED":
      return {
        title: "Final fee ready",
        body: amount
          ? `The final fee for ${number} is ${amount}. Review it and pay from your dashboard.`
          : `The final fee for ${number} is ready. Review it and pay from your dashboard.`,
      };
    case "PAYMENT_COMPLETED":
      return {
        title: "Payment completed",
        body: amount
          ? `We received your payment of ${amount} for ${number}. Thank you!`
          : `We received your payment for ${number}. Thank you!`,
      };
    case "RECYCLING_COMPLETED":
      return {
        title: "Recycling recorded",
        body: `The collected waste from ${number} has been processed for recycling.`,
      };
    case "REQUEST_COMPLETED":
      return {
        title: "Pickup request completed",
        body: `${number} is complete. Thank you for recycling with Bin Smart.`,
      };
  }
}

/**
 * Pure planner: turns one request-lifecycle event into ready-to-deliver
 * notification inputs (recipients, role-specific link, copy, dedupe key).
 * Throws on programmer errors (bad type/request id); `notifyRequestEvent`
 * catches and logs instead of letting them reach the business action.
 */
export function buildRequestNotifications(
  type: RequestNotificationType,
  context: RequestNotificationContext,
): PlannedNotification[] {
  if (!(REQUEST_NOTIFICATION_TYPES as readonly string[]).includes(type)) {
    throw new Error(`Unsupported request notification type: ${String(type)}`);
  }
  if (!OBJECT_ID_PATTERN.test(context.requestId)) {
    throw new Error("Request id must be a 24-hex ObjectId.");
  }

  return notificationEventRecipients(type, context).map((recipient) => {
    const copy = buildRequestCopy(type, recipient, context);
    const baseDedupeKey = notificationDedupeKey({
      type,
      requestId: context.requestId,
      userId: recipient.userId,
    });
    const discriminator = clip(context.dedupeDiscriminator, 40);
    return {
      recipient,
      input: {
        userId: recipient.userId,
        type,
        title: copy.title,
        body: copy.body,
        link: REQUEST_LINKS[recipient.role](context.requestId),
        dedupeKey: discriminator
          ? `${baseDedupeKey}:${discriminator}`
          : baseDedupeKey,
      },
    };
  });
}

/**
 * Delivers all notifications for a request-lifecycle event through `notify`.
 * Never throws: a planning or delivery failure is logged with the event and
 * request id, and the caller's already-committed business change is kept.
 * Call this after the conditional database update succeeds, never before.
 */
export async function notifyRequestEvent(
  type: RequestNotificationType,
  context: RequestNotificationContext,
): Promise<Array<NotificationDto | null>> {
  let planned: PlannedNotification[];
  try {
    planned = buildRequestNotifications(type, context);
  } catch (error) {
    logger.warn(
      {
        type,
        requestId:
          typeof context === "object" && context !== null
            ? context.requestId
            : undefined,
        errName: error instanceof Error ? error.name : typeof error,
      },
      "Notification event could not be planned; business change was kept",
    );
    return [];
  }
  return notifyMany(planned.map((item) => item.input));
}
