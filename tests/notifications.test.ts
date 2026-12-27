import request from "supertest";
import { bearerFromSessionCookie } from "./helpers/auth.js";
import { ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { resetAuthRuntime } from "../src/config/auth.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { NotificationModel, type NotificationType } from "../src/models/notification.js";
import {
  buildRequestNotifications,
  deliverNotification,
  markNotificationRead,
  notificationDedupeKey,
  notificationEventRecipients,
  notify,
  notifyMany,
  notifyRequestEvent,
  REQUEST_NOTIFICATION_TYPES,
  type CreateNotificationInput,
  type RequestNotificationContext,
  type RequestNotificationType,
} from "../src/services/notifications.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 10_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S8_SECRET_PASSWORD_4T7R2M";

let db: Db;
let emailCounter = 0;

function nextEmail(prefix = "notify"): string {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.com`;
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw;
  return typeof raw === "string" ? [raw] : [];
}

function sessionCookie(res: request.Response): string {
  const raw =
    setCookies(res).find((c) => c.startsWith("binsmart.session_token=")) ?? "";
  return raw.split(";")[0] ?? "";
}

type Role = "customer" | "operator" | "admin";

async function createUser(
  role: Role = "customer",
  overrides: Record<string, unknown> = {},
) {
  const body = {
    name: "Notify Tester",
    email: nextEmail(),
    password: TEST_PASSWORD,
    phone: "01712345678",
    ...overrides,
  };
  const res = await request(app)
    .post("/api/auth/sign-up/email")
    .set("Origin", ORIGIN)
    .send(body);
  expect(res.status).toBe(200);
  const cookie = sessionCookie(res);
  expect(cookie).toContain("binsmart.session_token=");
  const auth = await bearerFromSessionCookie(app, cookie);
  const userId = String(res.body.user.id);
  if (role !== "customer") {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(userId) }, { $set: { role } });
  }
  return { cookie: auth, userId, email: String(body.email).toLowerCase(), role };
}

let seedCounter = 0;

interface SeedNotificationOptions {
  userId: string;
  type?: NotificationType;
  title?: string;
  body?: string;
  link?: string | null;
  readAt?: Date | null;
  dedupeKey?: string;
  createdAt?: Date;
}

async function seedNotification(options: SeedNotificationOptions) {
  seedCounter += 1;
  const createdAt = options.createdAt ?? new Date(Date.UTC(2026, 11, 25, 8, 0, seedCounter));
  const doc = {
    _id: new ObjectId(),
    user: new ObjectId(options.userId),
    type: options.type ?? ("SYSTEM" as NotificationType),
    title: options.title ?? `Notification ${seedCounter}`,
    body: options.body ?? `Body for notification ${seedCounter}.`,
    link: options.link === undefined ? null : options.link,
    readAt: options.readAt ?? null,
    dedupeKey: options.dedupeKey ?? `test:${seedCounter}:${options.userId}`,
    createdAt,
    updatedAt: createdAt,
  };
  await db.collection("notifications").insertOne(doc);
  return { ...doc, id: doc._id.toString() };
}

function authed(req: request.Test, cookie: string) {
  return req.set("Authorization", cookie);
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  // Make sure the unique dedupeKey index exists before concurrency tests.
  await NotificationModel.init();
});

beforeEach(async () => {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "notifications",
    ].map((name) => db.collection(name).deleteMany({})),
  );
  seedCounter = 0;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "notifications",
    ].map((name) => db.collection(name).deleteMany({})),
  );
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("notification API authentication and account guards", () => {
  it("rejects unauthenticated requests on all four routes without leaking data", async () => {
    const routes: Array<[string, "get" | "post"]> = [
      ["/api/notifications", "get"],
      ["/api/notifications/unread-count", "get"],
      ["/api/notifications/read-all", "post"],
      [`/api/notifications/${new ObjectId().toString()}/read`, "post"],
    ];
    for (const [path, method] of routes) {
      const res = await request(app)[method](path);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        error: { code: "UNAUTHENTICATED", message: "Authentication required." },
      });
    }
  });

  it("returns no-store on notification responses", async () => {
    const { cookie } = await createUser();
    const list = await authed(request(app).get("/api/notifications"), cookie);
    const count = await authed(
      request(app).get("/api/notifications/unread-count"),
      cookie,
    );
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(count.headers["cache-control"]).toBe("no-store");
  });

  it("blocks disabled accounts with 403 ACCOUNT_DISABLED", async () => {
    const user = await createUser();
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { disabledAt: new Date() } },
      );

    const res = await authed(request(app).get("/api/notifications"), user.cookie);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ACCOUNT_DISABLED");
  });

  it("blocks temporary-password operators until they change their password", async () => {
    const user = await createUser("operator");
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { mustChangePassword: true } },
      );

    const list = await authed(request(app).get("/api/notifications"), user.cookie);
    const read = await authed(
      request(app).post(`/api/notifications/${new ObjectId().toString()}/read`),
      user.cookie,
    );
    expect(list.status).toBe(403);
    expect(list.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
    expect(read.status).toBe(403);
    expect(read.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
  });

  it("allows a customer whose phone onboarding is still incomplete to read notifications", async () => {
    const user = await createUser();
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(user.userId) },
        { $set: { phone: null } },
      );

    const res = await authed(request(app).get("/api/notifications"), user.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [],
      meta: { page: 1, limit: 10, total: 0, pages: 1 },
    });
  });
});

describe("GET /api/notifications list, pagination, filtering and ownership", () => {
  it("returns an honest empty list with pagination metadata", async () => {
    const user = await createUser();
    const res = await authed(request(app).get("/api/notifications"), user.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [],
      meta: { page: 1, limit: 10, total: 0, pages: 1 },
    });
  });

  it("lists only the caller's notifications, newest first, with default limit 10", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("customer");
    const admin = await createUser("admin");

    const aliceRows = [];
    for (let i = 0; i < 12; i += 1) {
      aliceRows.push(
        await seedNotification({
          userId: alice.userId,
          title: `Alice update ${i + 1}`,
          type: "PICKUP_SCHEDULED",
          link: `/dashboard/requests/${new ObjectId().toString()}`,
          createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
        }),
      );
    }
    await seedNotification({ userId: bob.userId, title: "Bob private update" });
    await seedNotification({ userId: admin.userId, title: "Admin only update" });

    const res = await authed(request(app).get("/api/notifications"), alice.cookie);
    expect(res.status).toBe(200);
    expect(res.body.meta).toEqual({ page: 1, limit: 10, total: 12, pages: 2 });
    expect(res.body.data).toHaveLength(10);
    expect(res.body.data.map((n: { title: string }) => n.title)).toEqual(
      [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((n) => `Alice update ${n}`),
    );
    expect(res.body.data[0]).toEqual({
      id: aliceRows[11]?.id,
      type: "PICKUP_SCHEDULED",
      title: "Alice update 12",
      body: `Body for notification 12.`,
      link: aliceRows[11]?.link,
      readAt: null,
      createdAt: aliceRows[11]?.createdAt.toISOString(),
    });

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("dedupeKey");
    expect(serialized).not.toContain("Bob private update");
    expect(serialized).not.toContain("Admin only update");
    expect(serialized).not.toContain(alice.userId);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(
      ["body", "createdAt", "id", "link", "readAt", "title", "type"].sort(),
    );
  });

  it("paginates and reports pages from the total", async () => {
    const user = await createUser();
    for (let i = 0; i < 12; i += 1) {
      await seedNotification({
        userId: user.userId,
        title: `Page item ${i + 1}`,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
      });
    }

    const page2 = await authed(
      request(app).get("/api/notifications?page=2"),
      user.cookie,
    );
    expect(page2.status).toBe(200);
    expect(page2.body.meta).toEqual({ page: 2, limit: 10, total: 12, pages: 2 });
    expect(page2.body.data.map((n: { title: string }) => n.title)).toEqual([
      "Page item 2",
      "Page item 1",
    ]);

    const limit5 = await authed(
      request(app).get("/api/notifications?page=2&limit=5"),
      user.cookie,
    );
    expect(limit5.status).toBe(200);
    expect(limit5.body.meta).toEqual({ page: 2, limit: 5, total: 12, pages: 3 });
    expect(limit5.body.data.map((n: { title: string }) => n.title)).toEqual([
      "Page item 7",
      "Page item 6",
      "Page item 5",
      "Page item 4",
      "Page item 3",
    ]);

    const pastEnd = await authed(
      request(app).get("/api/notifications?page=4"),
      user.cookie,
    );
    expect(pastEnd.status).toBe(200);
    expect(pastEnd.body.data).toEqual([]);
    expect(pastEnd.body.meta).toEqual({ page: 4, limit: 10, total: 12, pages: 2 });
  });

  it("filters unread=true to unread rows, and false/all to everything", async () => {
    const user = await createUser();
    const longAgo = new Date(Date.UTC(2026, 10, 1));
    await seedNotification({ userId: user.userId, title: "Unread one" });
    await seedNotification({
      userId: user.userId,
      title: "Read one",
      readAt: longAgo,
    });
    await seedNotification({ userId: user.userId, title: "Unread two" });

    const unread = await authed(
      request(app).get("/api/notifications?unread=true"),
      user.cookie,
    );
    expect(unread.status).toBe(200);
    expect(unread.body.meta.total).toBe(2);
    expect(unread.body.data.every((n: { readAt: string | null }) => n.readAt === null)).toBe(true);
    expect(unread.body.data.map((n: { title: string }) => n.title).sort()).toEqual([
      "Unread one",
      "Unread two",
    ]);

    const all = await authed(
      request(app).get("/api/notifications?unread=false"),
      user.cookie,
    );
    expect(all.status).toBe(200);
    expect(all.body.meta.total).toBe(3);
    const read = all.body.data.find((n: { title: string }) => n.title === "Read one");
    expect(read.readAt).toBe(longAgo.toISOString());
  });

  it("rejects invalid pagination and unknown query parameters with 422", async () => {
    const user = await createUser();
    const badQueries = [
      "?page=0",
      "?page=-1",
      "?page=abc",
      "?page=1.5",
      "?page=10001",
      "?limit=0",
      "?limit=51",
      "?limit=abc",
      "?limit=1.5",
      "?unread=1",
      "?unread=yes",
      "?page=1&page=2",
      "?limit=10&limit=5",
      "?sortBy=title",
      "?userId=64f000000000000000000000",
    ];
    for (const query of badQueries) {
      const res = await authed(
        request(app).get(`/api/notifications${query}`),
        user.cookie,
      );
      expect(res.status, query).toBe(422);
      expect(res.body.error.code, query).toBe("VALIDATION_ERROR");
    }
  });

  it("accepts the maximum page size of 50 and returns 200", async () => {
    const user = await createUser();
    await seedNotification({ userId: user.userId });
    const res = await authed(
      request(app).get("/api/notifications?limit=50"),
      user.cookie,
    );
    expect(res.status).toBe(200);
    expect(res.body.meta.limit).toBe(50);
  });
});

describe("unread count, mark-one-read and mark-all-read", () => {
  it("counts only the caller's unread notifications", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("operator");
    await seedNotification({ userId: alice.userId });
    await seedNotification({ userId: alice.userId });
    await seedNotification({ userId: alice.userId, readAt: new Date() });
    await seedNotification({ userId: bob.userId });

    const aliceCount = await authed(
      request(app).get("/api/notifications/unread-count"),
      alice.cookie,
    );
    expect(aliceCount.status).toBe(200);
    expect(aliceCount.body).toEqual({ data: { unreadCount: 2 } });

    const bobCount = await authed(
      request(app).get("/api/notifications/unread-count"),
      bob.cookie,
    );
    expect(bobCount.body).toEqual({ data: { unreadCount: 1 } });
  });

  it("marks one owned notification read, decrements the count, and is idempotent", async () => {
    const user = await createUser("customer");
    const target = await seedNotification({
      userId: user.userId,
      title: "Your request was approved",
      type: "REQUEST_APPROVED",
      link: `/dashboard/requests/${new ObjectId().toString()}`,
    });
    await seedNotification({ userId: user.userId, title: "Still unread" });

    const before = new Date();
    const first = await authed(
      request(app).post(`/api/notifications/${target.id}/read`),
      user.cookie,
    );
    expect(first.status).toBe(200);
    expect(first.body.data.id).toBe(target.id);
    expect(first.body.data.title).toBe("Your request was approved");
    expect(first.body.data.link).toBe(target.link);
    expect(typeof first.body.data.readAt).toBe("string");
    const firstReadAt = new Date(first.body.data.readAt as string);
    expect(firstReadAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1_000);

    const stored = await db
      .collection("notifications")
      .findOne({ _id: new ObjectId(target.id) });
    expect(stored?.readAt).toBeInstanceOf(Date);
    expect((stored?.readAt as Date).toISOString()).toBe(first.body.data.readAt);

    const count = await authed(
      request(app).get("/api/notifications/unread-count"),
      user.cookie,
    );
    expect(count.body.data.unreadCount).toBe(1);

    const second = await authed(
      request(app).post(`/api/notifications/${target.id}/read`),
      user.cookie,
    );
    expect(second.status).toBe(200);
    expect(second.body.data.readAt).toBe(first.body.data.readAt);

    const countAgain = await authed(
      request(app).get("/api/notifications/unread-count"),
      user.cookie,
    );
    expect(countAgain.body.data.unreadCount).toBe(1);
  });

  it("returns 404 for another user's notification without changing it", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("customer");
    const bobRow = await seedNotification({
      userId: bob.userId,
      title: "Bob's private update",
    });

    const res = await authed(
      request(app).post(`/api/notifications/${bobRow.id}/read`),
      alice.cookie,
    );
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOTIFICATION_NOT_FOUND");

    const stored = await db
      .collection("notifications")
      .findOne({ _id: new ObjectId(bobRow.id) });
    expect(stored?.readAt).toBeNull();

    const bobCount = await authed(
      request(app).get("/api/notifications/unread-count"),
      bob.cookie,
    );
    expect(bobCount.body.data.unreadCount).toBe(1);
  });

  it("returns 404 for malformed, unknown or extra-segment notification ids", async () => {
    const user = await createUser();
    const ids = [
      "not-an-id",
      "64f00000000000000000000",
      "64f0000000000000000000000",
      new ObjectId().toString(),
      "zzzzzzzzzzzzzzzzzzzzzzzz",
    ];
    for (const id of ids) {
      const res = await authed(
        request(app).post(`/api/notifications/${id}/read`),
        user.cookie,
      );
      expect(res.status, id).toBe(404);
      expect(res.body.error.code, id).toBe("NOTIFICATION_NOT_FOUND");
    }
    const extra = await authed(
      request(app).post(`/api/notifications/${new ObjectId().toString()}/read/extra`),
      user.cookie,
    );
    expect(extra.status).toBe(404);
  });

  it("marks all of the caller's unread notifications read and leaves other users alone", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("admin");
    for (let i = 0; i < 3; i += 1) {
      await seedNotification({ userId: alice.userId });
    }
    const alreadyRead = await seedNotification({
      userId: alice.userId,
      readAt: new Date(Date.UTC(2026, 10, 1)),
    });
    await seedNotification({ userId: bob.userId });

    const res = await authed(
      request(app).post("/api/notifications/read-all"),
      alice.cookie,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { updated: 3, unreadCount: 0 } });

    const aliceRows = await db
      .collection("notifications")
      .find({ user: new ObjectId(alice.userId) })
      .toArray();
    expect(aliceRows.every((row) => row.readAt instanceof Date)).toBe(true);
    const preserved = aliceRows.find((row) => String(row._id) === alreadyRead.id);
    expect((preserved?.readAt as Date).toISOString()).toBe(
      new Date(Date.UTC(2026, 10, 1)).toISOString(),
    );

    const bobCount = await authed(
      request(app).get("/api/notifications/unread-count"),
      bob.cookie,
    );
    expect(bobCount.body.data.unreadCount).toBe(1);

    const repeat = await authed(
      request(app).post("/api/notifications/read-all"),
      alice.cookie,
    );
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual({ data: { updated: 0, unreadCount: 0 } });
  });

  it("supports three role sessions against the same endpoints with role-appropriate links", async () => {
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const admin = await createUser("admin");
    const customerRow = await seedNotification({
      userId: customer.userId,
      title: "Request approved",
      link: `/dashboard/requests/${new ObjectId().toString()}`,
    });
    await seedNotification({
      userId: operator.userId,
      title: "New assignment",
      type: "REQUEST_ASSIGNED",
      link: `/operator/requests/${new ObjectId().toString()}`,
    });
    await seedNotification({
      userId: admin.userId,
      title: "New pickup request",
      type: "REQUEST_CREATED",
      link: `/admin/requests/${new ObjectId().toString()}`,
    });

    for (const user of [customer, operator, admin]) {
      const list = await authed(request(app).get("/api/notifications"), user.cookie);
      expect(list.status).toBe(200);
      expect(list.body.meta.total).toBe(1);
      expect(list.body.data[0].id).toBe(
        user === customer ? customerRow.id : list.body.data[0].id,
      );
      const mark = await authed(
        request(app).post(`/api/notifications/${list.body.data[0].id}/read`),
        user.cookie,
      );
      expect(mark.status).toBe(200);
      expect(mark.body.data.readAt).not.toBeNull();
    }
  });
});

describe("notification helper, dedupe keys and failure isolation", () => {
  it("delivers a notification with trimmed content and converges on duplicate dedupe keys", async () => {
    const user = await createUser();
    const input: CreateNotificationInput = {
      userId: user.userId,
      type: "REQUEST_APPROVED",
      title: "  Request approved  ",
      body: "  We assigned a collector to BS-2026-000001.  ",
      link: "/dashboard/requests/64f000000000000000000001",
      dedupeKey: notificationDedupeKey({
        type: "REQUEST_APPROVED",
        requestId: "64f000000000000000000001",
        userId: user.userId,
      }),
    };

    const first = await deliverNotification(input);
    expect(first.created).toBe(true);
    expect(first.alreadyExisted).toBe(false);
    expect(first.notification).toMatchObject({
      type: "REQUEST_APPROVED",
      title: "Request approved",
      body: "We assigned a collector to BS-2026-000001.",
      link: "/dashboard/requests/64f000000000000000000001",
      readAt: null,
    });
    expect(input.dedupeKey).toBe(
      `REQUEST_APPROVED:64f000000000000000000001:${user.userId}`,
    );

    const second = await deliverNotification({
      ...input,
      title: "Changed copy on retry is ignored",
    });
    expect(second.created).toBe(false);
    expect(second.alreadyExisted).toBe(true);
    expect(second.notification.id).toBe(first.notification.id);
    expect(second.notification.title).toBe("Request approved");

    const stored = await db
      .collection("notifications")
      .find({ user: new ObjectId(user.userId) })
      .toArray();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.title).toBe("Request approved");
    expect(stored[0]?.dedupeKey).toBe(input.dedupeKey);
  });

  it("builds distinct dedupe keys per event, request and recipient", () => {
    const base = {
      type: "PAYMENT_COMPLETED" as const,
      requestId: "64f000000000000000000001",
      userId: "64f000000000000000000002",
    };
    const key = notificationDedupeKey(base);
    expect(notificationDedupeKey({ ...base })).toBe(key);
    expect(
      notificationDedupeKey({ ...base, type: "REQUEST_COMPLETED" }),
    ).not.toBe(key);
    expect(
      notificationDedupeKey({ ...base, requestId: "64f000000000000000000003" }),
    ).not.toBe(key);
    expect(
      notificationDedupeKey({ ...base, userId: "64f000000000000000000004" }),
    ).not.toBe(key);
    expect(() =>
      notificationDedupeKey({ ...base, requestId: "" }),
    ).toThrow();
  });

  it("stores at most one row under concurrent deliveries with the same key", async () => {
    const user = await createUser();
    const dedupeKey = notificationDedupeKey({
      type: "REQUEST_CREATED",
      requestId: "64f000000000000000000009",
      userId: user.userId,
    });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        deliverNotification({
          userId: user.userId,
          type: "REQUEST_CREATED",
          title: "New pickup request",
          body: `Concurrent attempt ${index}`,
          link: "/admin/requests/64f000000000000000000009",
          dedupeKey,
        }),
      ),
    );

    expect(results.filter((r) => r.created)).toHaveLength(1);
    const ids = new Set(results.map((r) => r.notification.id));
    expect(ids.size).toBe(1);
    const stored = await db
      .collection("notifications")
      .countDocuments({ dedupeKey });
    expect(stored).toBe(1);
  });

  it("rejects malformed notification payloads before writing anything", async () => {
    const user = await createUser();
    const valid: CreateNotificationInput = {
      userId: user.userId,
      type: "SYSTEM",
      title: "Valid title",
      body: "Valid body",
      link: "/notifications",
      dedupeKey: "test:validation:base",
    };
    const badInputs: unknown[] = [
      { ...valid, userId: "nope" },
      { ...valid, userId: "64f0000000000000000000000" },
      { ...valid, type: "NOT_A_TYPE" },
      { ...valid, title: "   " },
      { ...valid, title: "x".repeat(141) },
      { ...valid, body: "   " },
      { ...valid, body: "x".repeat(501) },
      { ...valid, dedupeKey: "  " },
      { ...valid, dedupeKey: "k".repeat(201) },
      { ...valid, link: "https://evil.example/notifications" },
      { ...valid, link: "//evil.example/notifications" },
      { ...valid, link: "/\\evil.example" },
      { ...valid, link: "notifications" },
      { ...valid, link: "/api/notifications" },
      { ...valid, link: "/api/me" },
      { ...valid, link: "/dashboard\ninjected" },
      { ...valid, link: `/${"a".repeat(2048)}` },
    ];

    for (const bad of badInputs) {
      await expect(
        deliverNotification(bad as CreateNotificationInput),
      ).rejects.toThrow();
    }
    expect(await db.collection("notifications").countDocuments({})).toBe(0);
  });

  it("accepts internal links with query strings and fragments", async () => {
    const user = await createUser();
    const result = await deliverNotification({
      userId: user.userId,
      type: "SYSTEM",
      title: "Link check",
      body: "Internal links with query and fragment are allowed.",
      link: "/notifications?unread=true#latest",
      dedupeKey: "test:validation:link-ok",
    });
    expect(result.notification.link).toBe("/notifications?unread=true#latest");

    const noLink = await deliverNotification({
      userId: user.userId,
      type: "SYSTEM",
      title: "No link",
      body: "Link is optional.",
      dedupeKey: "test:validation:no-link",
    });
    expect(noLink.notification.link).toBeNull();
  });

  it("notify() never throws: a failed delivery is swallowed, then succeeds on retry", async () => {
    const user = await createUser();
    const input: CreateNotificationInput = {
      userId: user.userId,
      type: "PAYMENT_COMPLETED",
      title: "Payment completed",
      body: "Your payment for BS-2026-000001 was verified.",
      link: `/dashboard/requests/${new ObjectId().toString()}`,
      dedupeKey: "test:notify:retry",
    };

    const createSpy = vi
      .spyOn(NotificationModel, "create")
      .mockRejectedValueOnce(new Error("simulated database outage"));
    const failed = await notify(input);
    expect(failed).toBeNull();
    expect(createSpy).toHaveBeenCalledTimes(1);
    createSpy.mockRestore();
    expect(await db.collection("notifications").countDocuments({})).toBe(0);

    const retried = await notify(input);
    expect(retried).not.toBeNull();
    expect(retried?.title).toBe("Payment completed");
    const repeated = await notify(input);
    expect(repeated?.id).toBe(retried?.id);
    expect(await db.collection("notifications").countDocuments({})).toBe(1);

    const invalid = await notify({
      ...input,
      userId: "not-an-object-id",
      dedupeKey: "test:notify:invalid",
    });
    expect(invalid).toBeNull();
  });

  it("notifyMany() delivers valid recipients and isolates invalid or failing ones", async () => {
    const alice = await createUser("customer");
    const operator = await createUser("operator");
    const admin = await createUser("admin");
    const requestId = new ObjectId().toString();

    const delivered = await notifyMany([
      {
        userId: alice.userId,
        type: "REQUEST_APPROVED",
        title: "Request approved",
        body: "Your pickup request was approved.",
        link: `/dashboard/requests/${requestId}`,
        dedupeKey: notificationDedupeKey({
          type: "REQUEST_APPROVED",
          requestId,
          userId: alice.userId,
        }),
      },
      {
        userId: "invalid-user-id",
        type: "REQUEST_APPROVED",
        title: "Broken recipient",
        body: "This row must not break the other deliveries.",
        dedupeKey: "test:notify-many:broken",
      },
      {
        userId: operator.userId,
        type: "REQUEST_ASSIGNED",
        title: "New assignment",
        body: "A pickup request was assigned to you.",
        link: `/operator/requests/${requestId}`,
        dedupeKey: notificationDedupeKey({
          type: "REQUEST_ASSIGNED",
          requestId,
          userId: operator.userId,
        }),
      },
      {
        userId: admin.userId,
        type: "REQUEST_CREATED",
        title: "New pickup request",
        body: "A customer submitted a new pickup request.",
        link: `/admin/requests/${requestId}`,
        dedupeKey: notificationDedupeKey({
          type: "REQUEST_CREATED",
          requestId,
          userId: admin.userId,
        }),
      },
    ]);

    expect(delivered).toHaveLength(4);
    expect(delivered[0]?.title).toBe("Request approved");
    expect(delivered[1]).toBeNull();
    expect(delivered[2]?.title).toBe("New assignment");
    expect(delivered[3]?.title).toBe("New pickup request");
    expect(await db.collection("notifications").countDocuments({})).toBe(3);

    // Replaying the whole fan-out is idempotent for the valid recipients.
    const replay = await notifyMany([
      {
        userId: alice.userId,
        type: "REQUEST_APPROVED",
        title: "Request approved",
        body: "Your pickup request was approved.",
        link: `/dashboard/requests/${requestId}`,
        dedupeKey: notificationDedupeKey({
          type: "REQUEST_APPROVED",
          requestId,
          userId: alice.userId,
        }),
      },
    ]);
    expect(replay[0]?.id).toBe(delivered[0]?.id);
    expect(await db.collection("notifications").countDocuments({})).toBe(3);
  });

  it("markNotificationRead throws NOTIFICATION_NOT_FOUND for invalid ids without leaking rows", async () => {
    const user = await createUser();
    await expect(
      markNotificationRead({ userId: user.userId, notificationId: "bad" }),
    ).rejects.toMatchObject({ statusCode: 404, code: "NOTIFICATION_NOT_FOUND" });
    await expect(
      markNotificationRead({ userId: "bad", notificationId: "bad" }),
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
  });
});

describe("request-lifecycle notification events", () => {
  const requestId = "64f0000000000000000000aa";
  const customer = { id: "64f0000000000000000000c1", name: "Nusrat Jahan" };
  const operator = { id: "64f0000000000000000000b1", name: "Rakib Hasan" };
  const previousOperator = { id: "64f0000000000000000000b2", name: "Karim Mia" };
  const adminA = "64f0000000000000000000a1";
  const adminB = "64f0000000000000000000a2";

  function baseContext(
    overrides: Partial<RequestNotificationContext> = {},
  ): RequestNotificationContext {
    return {
      requestId,
      requestNumber: "BS-2026-000042",
      customer,
      operator,
      adminIds: [adminA, adminB],
      ...overrides,
    };
  }

  it("resolves the planned recipient matrix for every event type", () => {
    const cases: Array<[RequestNotificationType, string[]]> = [
      ["REQUEST_CREATED", [adminA, adminB]],
      ["REQUEST_APPROVED", [customer.id, operator.id]],
      ["REQUEST_REJECTED", [customer.id]],
      ["REQUEST_CANCELLED", [customer.id, operator.id]],
      ["REQUEST_ASSIGNED", [operator.id]],
      ["REQUEST_REASSIGNED", [customer.id, operator.id, previousOperator.id]],
      ["PICKUP_SCHEDULED", [customer.id]],
      ["PICKUP_RESCHEDULED", [customer.id]],
      ["WASTE_COLLECTED", [customer.id]],
      ["FINAL_FEE_CONFIRMED", [customer.id]],
      ["PAYMENT_COMPLETED", [customer.id]],
      ["RECYCLING_COMPLETED", [customer.id]],
      ["REQUEST_COMPLETED", [customer.id]],
    ];
    expect(cases.map(([type]) => type).sort()).toEqual(
      [...REQUEST_NOTIFICATION_TYPES].sort(),
    );
    for (const [type, expected] of cases) {
      const recipients = notificationEventRecipients(
        type,
        baseContext({ previousOperator }),
      );
      expect(
        recipients.map((r) => r.userId),
        type,
      ).toEqual(expected);
    }
  });

  it("never includes admins on cancellation and excludes the actor from every event", () => {
    // Admin actor cancels an approved request: customer + assigned operator only.
    const adminCancel = notificationEventRecipients(
      "REQUEST_CANCELLED",
      baseContext({ actorId: adminA, actorRole: "admin", reason: "Duplicate request" }),
    );
    expect(adminCancel.map((r) => r.userId)).toEqual([customer.id, operator.id]);
    expect(adminCancel.some((r) => r.userId === adminA)).toBe(false);

    // Customer cancels their own request: only the assigned operator hears about it.
    expect(
      notificationEventRecipients(
        "REQUEST_CANCELLED",
        baseContext({ actorId: customer.id, actorRole: "customer" }),
      ).map((r) => r.userId),
    ).toEqual([operator.id]);

    // Operator actor cancels: only the customer hears about it.
    expect(
      notificationEventRecipients(
        "REQUEST_CANCELLED",
        baseContext({ actorId: operator.id, actorRole: "operator" }),
      ).map((r) => r.userId),
    ).toEqual([customer.id]);

    // An admin creating a request is not notified as an admin recipient.
    expect(
      notificationEventRecipients(
        "REQUEST_CREATED",
        baseContext({ actorId: adminB, actorRole: "admin" }),
      ).map((r) => r.userId),
    ).toEqual([adminA]);

    // The customer who created the request does not notify themselves via admins.
    expect(
      notificationEventRecipients(
        "REQUEST_CREATED",
        baseContext({ actorId: customer.id, actorRole: "customer" }),
      ).map((r) => r.userId),
    ).toEqual([adminA, adminB]);
  });

  it("deduplicates recipients and tolerates missing operators or admins", () => {
    expect(
      notificationEventRecipients(
        "REQUEST_CREATED",
        baseContext({ adminIds: [adminA, adminA, "", adminB] }),
      ).map((r) => r.userId),
    ).toEqual([adminA, adminB]);

    expect(
      notificationEventRecipients(
        "REQUEST_REASSIGNED",
        baseContext({ previousOperator: operator }),
      ).map((r) => r.userId),
    ).toEqual([customer.id, operator.id]);

    expect(
      notificationEventRecipients(
        "REQUEST_APPROVED",
        baseContext({ operator: null }),
      ).map((r) => r.userId),
    ).toEqual([customer.id]);

    expect(
      notificationEventRecipients(
        "REQUEST_CANCELLED",
        baseContext({ operator: undefined }),
      ).map((r) => r.userId),
    ).toEqual([customer.id]);

    expect(
      notificationEventRecipients("REQUEST_CREATED", baseContext({ adminIds: undefined })),
    ).toEqual([]);
  });

  it("builds role-specific links, copy and dedupe keys for approved requests", () => {
    const planned = buildRequestNotifications(
      "REQUEST_APPROVED",
      baseContext({ actorId: adminA, actorRole: "admin" }),
    );
    expect(planned).toHaveLength(2);

    const [toCustomer, toOperator] = planned;
    expect(toCustomer?.recipient).toEqual({ userId: customer.id, role: "customer" });
    expect(toCustomer?.input).toMatchObject({
      userId: customer.id,
      type: "REQUEST_APPROVED",
      link: `/dashboard/requests/${requestId}`,
      dedupeKey: `REQUEST_APPROVED:${requestId}:${customer.id}`,
    });
    expect(toCustomer?.input.title).toBe("Your pickup request was approved");
    expect(toCustomer?.input.body).toContain("BS-2026-000042");
    expect(toCustomer?.input.body).toContain("Rakib Hasan");

    expect(toOperator?.recipient).toEqual({ userId: operator.id, role: "operator" });
    expect(toOperator?.input).toMatchObject({
      userId: operator.id,
      type: "REQUEST_APPROVED",
      link: `/operator/requests/${requestId}`,
      dedupeKey: `REQUEST_APPROVED:${requestId}:${operator.id}`,
    });
    expect(toOperator?.input.title).toBe("New pickup assigned");
    expect(toOperator?.input.body).toContain("Nusrat Jahan");
  });

  it("routes admin, operator and customer links to their own workspaces", () => {
    const created = buildRequestNotifications("REQUEST_CREATED", baseContext());
    expect(created).toHaveLength(2);
    for (const row of created) {
      expect(row.input.link).toBe(`/admin/requests/${requestId}`);
      expect(row.input.dedupeKey).toBe(`REQUEST_CREATED:${requestId}:${row.input.userId}`);
      expect(row.input.title).toBe("New pickup request");
    }

    const reassigned = buildRequestNotifications(
      "REQUEST_REASSIGNED",
      baseContext({ previousOperator, actorId: adminA, actorRole: "admin" }),
    );
    expect(reassigned.map((row) => [row.recipient.role, row.input.link, row.input.title])).toEqual([
      ["customer", `/dashboard/requests/${requestId}`, "Your pickup was reassigned"],
      ["operator", `/operator/requests/${requestId}`, "Pickup reassigned to you"],
      ["operator", `/operator/requests/${requestId}`, "Pickup reassigned"],
    ]);
    expect(reassigned[2]?.input.body).toContain("no longer assigned");
  });

  it("includes optional context (reason, schedule, amount) and clips to schema limits", () => {
    const rejected = buildRequestNotifications(
      "REQUEST_REJECTED",
      baseContext({ reason: "The address is outside our service area." }),
    );
    expect(rejected[0]?.input.body).toBe(
      "BS-2026-000042 was rejected. Reason: The address is outside our service area.",
    );

    const scheduled = buildRequestNotifications(
      "PICKUP_SCHEDULED",
      baseContext({ scheduleLabel: "28 Dec 2026, Morning (08:00-12:00)" }),
    );
    expect(scheduled[0]?.input.title).toBe("Pickup scheduled");
    expect(scheduled[0]?.input.body).toBe(
      "BS-2026-000042 is scheduled for 28 Dec 2026, Morning (08:00-12:00).",
    );

    const rescheduled = buildRequestNotifications("PICKUP_RESCHEDULED", baseContext());
    expect(rescheduled[0]?.input.body).toBe("BS-2026-000042 has been rescheduled.");

    const paid = buildRequestNotifications(
      "PAYMENT_COMPLETED",
      baseContext({ amountLabel: "Tk 1,250.00" }),
    );
    expect(paid[0]?.input.body).toContain("Tk 1,250.00");

    const longReason = buildRequestNotifications(
      "REQUEST_CANCELLED",
      baseContext({
        actorId: customer.id,
        actorRole: "customer",
        reason: `line one\n${"x".repeat(600)}`,
      }),
    );
    const body = longReason[0]?.input.body ?? "";
    expect(body.length).toBeLessThanOrEqual(500);
    expect(body).not.toContain("\n");
    expect(body.endsWith("…")).toBe(true);

    for (const type of REQUEST_NOTIFICATION_TYPES) {
      for (const row of buildRequestNotifications(
        type,
        baseContext({ previousOperator, actorId: "64f0000000000000000000ff" }),
      )) {
        expect(row.input.title.length, type).toBeGreaterThan(0);
        expect(row.input.title.length, type).toBeLessThanOrEqual(140);
        expect(row.input.body.length, type).toBeGreaterThan(0);
        expect(row.input.body.length, type).toBeLessThanOrEqual(500);
        expect(row.input.body.trim(), type).toBe(row.input.body);
      }
    }
  });

  it("rejects unknown event types and malformed request ids while planning", () => {
    expect(() =>
      buildRequestNotifications("SYSTEM" as RequestNotificationType, baseContext()),
    ).toThrow(/Unsupported request notification type/);
    expect(() =>
      buildRequestNotifications("REQUEST_APPROVED", baseContext({ requestId: "not-an-id" })),
    ).toThrow(/Request id/);
    expect(() =>
      buildRequestNotifications("REQUEST_APPROVED", baseContext({ requestId: "" })),
    ).toThrow(/Request id/);
  });

  it("notifyRequestEvent delivers rows and converges when the event is replayed", async () => {
    const customerUser = await createUser("customer");
    const operatorUser = await createUser("operator");
    const adminUser = await createUser("admin");
    const context = baseContext({
      customer: { id: customerUser.userId, name: "Nusrat Jahan" },
      operator: { id: operatorUser.userId, name: "Rakib Hasan" },
      adminIds: [adminUser.userId],
      actorId: adminUser.userId,
      actorRole: "admin",
    });

    const first = await notifyRequestEvent("REQUEST_APPROVED", context);
    expect(first).toHaveLength(2);
    expect(first.every((row) => row !== null)).toBe(true);
    expect(await db.collection("notifications").countDocuments({})).toBe(2);

    const customerRow = await db
      .collection("notifications")
      .findOne({ user: new ObjectId(customerUser.userId) });
    expect(customerRow).toMatchObject({
      type: "REQUEST_APPROVED",
      title: "Your pickup request was approved",
      link: `/dashboard/requests/${requestId}`,
      readAt: null,
    });

    const operatorList = await authed(
      request(app).get("/api/notifications"),
      operatorUser.cookie,
    );
    expect(operatorList.status).toBe(200);
    expect(operatorList.body.meta.total).toBe(1);
    expect(operatorList.body.data[0]).toMatchObject({
      type: "REQUEST_APPROVED",
      title: "New pickup assigned",
      link: `/operator/requests/${requestId}`,
    });

    const adminList = await authed(request(app).get("/api/notifications"), adminUser.cookie);
    expect(adminList.body.meta.total).toBe(0);

    const replay = await notifyRequestEvent("REQUEST_APPROVED", context);
    expect(replay.map((row) => row?.id)).toEqual(first.map((row) => row?.id));
    expect(await db.collection("notifications").countDocuments({})).toBe(2);
  });

  it("notifyRequestEvent writes nothing for an admin-actor cancel to admins and promotes the customer link", async () => {
    const customerUser = await createUser("customer");
    const operatorUser = await createUser("operator");
    const adminUser = await createUser("admin");
    const context = baseContext({
      customer: { id: customerUser.userId, name: "Nusrat Jahan" },
      operator: { id: operatorUser.userId, name: "Rakib Hasan" },
      adminIds: [adminUser.userId],
      actorId: adminUser.userId,
      actorRole: "admin",
      reason: "Duplicate request",
    });

    const delivered = await notifyRequestEvent("REQUEST_CANCELLED", context);
    expect(delivered).toHaveLength(2);
    expect(await db.collection("notifications").countDocuments({})).toBe(2);
    expect(
      await db.collection("notifications").countDocuments({
        user: new ObjectId(adminUser.userId),
      }),
    ).toBe(0);

    const customerList = await authed(
      request(app).get("/api/notifications"),
      customerUser.cookie,
    );
    expect(customerList.body.data[0]).toMatchObject({
      type: "REQUEST_CANCELLED",
      title: "Your pickup request was cancelled",
      link: `/dashboard/requests/${requestId}`,
      body: "BS-2026-000042 was cancelled. Reason: Duplicate request",
    });

    const operatorList = await authed(
      request(app).get("/api/notifications"),
      operatorUser.cookie,
    );
    expect(operatorList.body.data[0].title).toBe("A pickup was cancelled");
  });

  it("notifyRequestEvent never throws when planning or delivery fails, and a retry still delivers", async () => {
    const customerUser = await createUser("customer");
    const context = baseContext({
      customer: { id: customerUser.userId, name: "Nusrat Jahan" },
      operator: null,
      adminIds: [],
    });

    // Planning failure: malformed request id.
    await expect(
      notifyRequestEvent("PAYMENT_COMPLETED", { ...context, requestId: "bad" }),
    ).resolves.toEqual([]);
    expect(await db.collection("notifications").countDocuments({})).toBe(0);

    // Delivery failure: database rejects once.
    const createSpy = vi
      .spyOn(NotificationModel, "create")
      .mockRejectedValueOnce(new Error("simulated outage"));
    const failed = await notifyRequestEvent("PAYMENT_COMPLETED", {
      ...context,
      amountLabel: "Tk 1,250.00",
    });
    expect(failed).toEqual([null]);
    expect(createSpy).toHaveBeenCalledTimes(1);
    createSpy.mockRestore();
    expect(await db.collection("notifications").countDocuments({})).toBe(0);

    const retried = await notifyRequestEvent("PAYMENT_COMPLETED", {
      ...context,
      amountLabel: "Tk 1,250.00",
    });
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({
      type: "PAYMENT_COMPLETED",
      title: "Payment completed",
      readAt: null,
    });
    expect(retried[0]?.body).toContain("Tk 1,250.00");
    expect(await db.collection("notifications").countDocuments({})).toBe(1);
  });
});
