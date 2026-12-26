import { ObjectId, type Db } from "mongodb";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createApp } from "../src/app.js";
import { resetAuthRuntime } from "../src/config/auth.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { dhakaDateString } from "../src/lib/dhaka-date.js";
import { formatPickupScheduleLabel } from "../src/lib/pickup-schedule.js";
import { CollectionRequestModel } from "../src/models/collection-request.js";
import { NotificationModel } from "../src/models/notification.js";
import { seedCatalog } from "../src/services/catalog-seed.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 20_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S19_SECRET_PASSWORD_6R2W";

let db: Db;
let emailCounter = 0;

type Role = "customer" | "operator" | "admin";

interface TestUser {
  cookie: string;
  userId: string;
  email: string;
  name: string;
  role: Role;
}

interface FixtureCategory {
  id: string;
  name: string;
  slug: string;
  pricePerKgPoisha: number;
  active: boolean;
  image: { url: string; publicId: string };
}

interface FixtureArea {
  id: string;
  name: string;
  city: string;
  active: boolean;
}

let categories: Record<string, FixtureCategory>;
let areas: Record<string, FixtureArea>;

const SUMMARY_KEYS = [
  "assignedAt",
  "categories",
  "createdAt",
  "customer",
  "estimatedFeePoisha",
  "finalFeePoisha",
  "id",
  "itemCount",
  "paymentStatus",
  "pickup",
  "requestNumber",
  "schedule",
  "serviceArea",
  "status",
  "totalEstimatedGrams",
  "updatedAt",
];

const DETAIL_KEYS = [
  "assignedAt",
  "cancellation",
  "collection",
  "completedAt",
  "createdAt",
  "customer",
  "estimatedFeePoisha",
  "finalFeePoisha",
  "id",
  "items",
  "paidAt",
  "paymentStatus",
  "pickup",
  "requestNumber",
  "schedule",
  "serviceArea",
  "status",
  "timeline",
  "updatedAt",
];

const ITEM_KEYS = [
  "actualGrams",
  "category",
  "description",
  "estimatedGrams",
  "estimatedLineFeePoisha",
  "id",
  "nonRecyclableGrams",
  "processedAt",
  "processingNotes",
  "processingStatus",
  "recyclableGrams",
  "recyclingCenter",
  "unitPricePoishaPerKg",
  "wasteImage",
];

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

async function createUser(
  role: Role = "customer",
  overrides: Record<string, unknown> = {},
  options: { name?: string } = {},
): Promise<TestUser> {
  emailCounter += 1;
  const name = options.name ?? `S19 ${role} ${emailCounter}`;
  const email = String(
    overrides.email ?? `s19${role}${emailCounter}@example.com`,
  ).toLowerCase();
  const body = {
    name,
    email,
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
  const userId = String(res.body.user.id);
  if (role !== "customer") {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(userId) }, { $set: { role } });
  }
  return { cookie, userId, email, name, role };
}

function authed(
  method: "get" | "post" | "patch" | "delete",
  path: string,
  cookie?: string,
) {
  const req = request(app)[method](path);
  if (cookie) req.set("Cookie", cookie);
  return req;
}

async function loadFixtures() {
  const categoryRows = await db.collection("wastecategories").find({}).toArray();
  categories = Object.fromEntries(
    categoryRows.map((row) => [
      String(row.slug),
      {
        id: row._id.toString(),
        name: String(row.name),
        slug: String(row.slug),
        pricePerKgPoisha: Number(row.pricePerKgPoisha),
        active: Boolean(row.active),
        image: row.image as { url: string; publicId: string },
      },
    ]),
  );
  const areaRows = await db.collection("serviceareas").find({}).toArray();
  areas = Object.fromEntries(
    areaRows.map((row) => [
      String(row.name),
      {
        id: row._id.toString(),
        name: String(row.name),
        city: String(row.city),
        active: Boolean(row.active),
      },
    ]),
  );
}

async function cleanAll() {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "wastecategories",
      "serviceareas",
      "recyclingcenters",
      "collectionrequests",
      "notifications",
      "counters",
    ].map((name) => db.collection(name).deleteMany({})),
  );
}

function pickupDate(offsetDays = 1): string {
  const today = dhakaDateString();
  const [year, month, day] = today.split("-").map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day! + offsetDays));
  return date.toISOString().slice(0, 10);
}

function baseCreateBody(overrides: Record<string, unknown> = {}) {
  return {
    items: [
      {
        categoryId: categories.plastic!.id,
        estimatedGrams: 1500,
        description: "Clean bottles",
      },
    ],
    serviceAreaId: areas.Dhanmondi!.id,
    addressLine: "House 12, Road 5, Dhanmondi",
    preferredDate: pickupDate(1),
    preferredTimeSlot: "MORNING",
    instructions: "Call on arrival at the gate",
    ...overrides,
  };
}

async function createRequest(
  customer: TestUser,
  overrides: Record<string, unknown> = {},
) {
  const res = await authed("post", "/api/customer/requests", customer.cookie).send(
    baseCreateBody(overrides),
  );
  expect(res.status).toBe(201);
  return res.body.data as {
    id: string;
    requestNumber: string;
    estimatedFeePoisha: number;
    items: Array<{ id: string; estimatedLineFeePoisha: number }>;
    timeline: Array<Record<string, unknown>>;
  };
}

async function approveRequest(
  admin: TestUser,
  requestId: string,
  operatorId: string,
) {
  const res = await authed(
    "post",
    `/api/admin/requests/${requestId}/approve`,
    admin.cookie,
  ).send({ operatorId });
  expect(res.status).toBe(200);
  return res.body.data as { id: string; requestNumber: string };
}

async function createApprovedRequest(
  admin: TestUser,
  customer: TestUser,
  operator: TestUser,
  overrides: Record<string, unknown> = {},
) {
  const created = await createRequest(customer, overrides);
  await approveRequest(admin, created.id, operator.userId);
  return created;
}

async function setRequestFields(id: string, set: Record<string, unknown>) {
  await db
    .collection("collectionrequests")
    .updateOne({ _id: new ObjectId(id) }, { $set: set });
}

async function dbRequest(id: string) {
  return db.collection("collectionrequests").findOne({ _id: new ObjectId(id) });
}

async function notificationsFor(userId: string) {
  return db
    .collection("notifications")
    .find({ user: new ObjectId(userId) })
    .sort({ createdAt: 1 })
    .toArray();
}

async function allNotifications() {
  return db.collection("notifications").find({}).toArray();
}

function fieldErrors(res: request.Response) {
  return (res.body?.error?.fields ?? []) as Array<{
    path: string;
    message: string;
  }>;
}

function expectKeys(value: object, expected: string[]) {
  expect(Object.keys(value).sort()).toEqual([...expected].sort());
}

function expectValidationError(
  res: request.Response,
  path: string,
  messagePart?: string,
) {
  expect(res.status).toBe(422);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.body.error.code).toBe("VALIDATION_ERROR");
  const match = fieldErrors(res).find(
    (field) =>
      field.path === path &&
      (messagePart === undefined || field.message.includes(messagePart)),
  );
  expect(
    match,
    `expected field error at "${path}" containing "${messagePart ?? ""}", got ${JSON.stringify(fieldErrors(res))}`,
  ).toBeTruthy();
}

function schedulePath(id: string) {
  return `/api/operator/requests/${id}/schedule`;
}

function scheduleBody(overrides: Record<string, unknown> = {}) {
  return {
    pickupDate: pickupDate(2),
    timeSlot: "AFTERNOON",
    ...overrides,
  };
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  await Promise.all([CollectionRequestModel.init(), NotificationModel.init()]);
});

beforeEach(async () => {
  await cleanAll();
  await seedCatalog();
  await loadFixtures();
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("operator requests access control", () => {
  it("requires an operator session for every route and disables caching", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Guard" });
    const customer = await createUser("customer");
    const operator = await createUser("operator", {}, { name: "Op Guard" });
    const requestId = new ObjectId().toString();

    const routes: Array<["get" | "post", string, Record<string, unknown>?]> = [
      ["get", "/api/operator/requests"],
      ["get", `/api/operator/requests/${requestId}`],
      ["post", schedulePath(requestId), scheduleBody()],
    ];

    for (const [method, path, body] of routes) {
      const unauth = authed(method, path);
      if (body) unauth.send(body);
      const unauthRes = await unauth;
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers["cache-control"]).toBe("no-store");

      const asCustomer = authed(method, path, customer.cookie);
      if (body) asCustomer.send(body);
      const customerRes = await asCustomer;
      expect(customerRes.status).toBe(403);
      expect(customerRes.headers["cache-control"]).toBe("no-store");

      const asAdmin = authed(method, path, admin.cookie);
      if (body) asAdmin.send(body);
      const adminRes = await asAdmin;
      expect(adminRes.status).toBe(403);
      expect(adminRes.headers["cache-control"]).toBe("no-store");
    }

    const list = await authed("get", "/api/operator/requests", operator.cookie);
    expect(list.status).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body).toEqual({
      data: [],
      meta: { page: 1, limit: 10, total: 0, pages: 1 },
    });

    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(operator.userId) },
        { $set: { disabledAt: new Date() } },
      );
    const disabled = await authed("get", "/api/operator/requests", operator.cookie);
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe("ACCOUNT_DISABLED");
  });
});

describe("GET /api/operator/requests list", () => {
  it("lists only the signed-in operator's assigned requests with the required fields", async () => {
    const admin = await createUser("admin", {}, { name: "Admin List" });
    const operatorA = await createUser("operator", {}, { name: "Operator A" });
    const operatorB = await createUser("operator", {}, { name: "Operator B" });
    const alice = await createUser("customer", {}, { name: "Alice Rahman" });
    const bob = await createUser("customer", {}, { name: "Bob Karim" });

    const first = await createApprovedRequest(
      admin,
      alice,
      operatorA,
      {
        items: [
          { categoryId: categories.plastic!.id, estimatedGrams: 1500 },
          { categoryId: categories.paper!.id, estimatedGrams: 2500 },
        ],
      },
    );
    const second = await createApprovedRequest(admin, bob, operatorA, {
      serviceAreaId: areas.Mirpur!.id,
      preferredTimeSlot: "EVENING",
      preferredDate: pickupDate(3),
    });
    const otherOperator = await createApprovedRequest(admin, alice, operatorB);
    const unassigned = await createRequest(alice);

    const res = await authed("get", "/api/operator/requests", operatorA.cookie);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expectKeys(res.body, ["data", "meta"]);
    expect(res.body.meta).toEqual({ page: 1, limit: 10, total: 2, pages: 1 });
    expect(res.body.data).toHaveLength(2);

    const [newest, oldest] = res.body.data;
    expectKeys(newest, SUMMARY_KEYS);
    expectKeys(oldest, SUMMARY_KEYS);
    expect(newest).toMatchObject({
      id: second.id,
      requestNumber: second.requestNumber,
      status: "APPROVED",
      paymentStatus: "UNPAID",
      customer: {
        id: bob.userId,
        name: "Bob Karim",
        email: bob.email,
        phone: "01712345678",
      },
      serviceArea: { name: "Mirpur", city: "Dhaka" },
      pickup: {
        addressLine: "House 12, Road 5, Dhanmondi",
        preferredDate: pickupDate(3),
        preferredTimeSlot: "EVENING",
      },
      categories: [
        { name: "Plastic", slug: "plastic", estimatedGrams: 1500 },
      ],
      itemCount: 1,
      totalEstimatedGrams: 1500,
      estimatedFeePoisha: 3750,
      finalFeePoisha: null,
      schedule: null,
    });
    expect(oldest).toMatchObject({
      id: first.id,
      requestNumber: first.requestNumber,
      status: "APPROVED",
      customer: { id: alice.userId, name: "Alice Rahman" },
      pickup: {
        addressLine: "House 12, Road 5, Dhanmondi",
        preferredDate: pickupDate(1),
        preferredTimeSlot: "MORNING",
      },
      categories: [
        { name: "Plastic", slug: "plastic", estimatedGrams: 1500 },
        { name: "Paper & Cardboard", slug: "paper", estimatedGrams: 2500 },
      ],
      itemCount: 2,
      totalEstimatedGrams: 4000,
      estimatedFeePoisha: 6750,
    });
    expect(typeof oldest.assignedAt).toBe("string");
    expect(Number.isNaN(Date.parse(oldest.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(oldest.updatedAt))).toBe(false);

    const ids = res.body.data.map((row: { id: string }) => row.id);
    expect(ids).not.toContain(otherOperator.id);
    expect(ids).not.toContain(unassigned.id);

    const serialized = JSON.stringify(res.body);
    for (const forbidden of ["assignedBy", "byUser", "deleteUrl", "__v", "_id"]) {
      expect(serialized).not.toContain(forbidden);
    }

    const otherList = await authed(
      "get",
      "/api/operator/requests",
      operatorB.cookie,
    );
    expect(otherList.status).toBe(200);
    expect(otherList.body.data.map((row: { id: string }) => row.id)).toEqual([
      otherOperator.id,
    ]);
  });

  it("searches literal case-insensitive request number, customer name and pickup address scoped to the operator", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Search" });
    const operatorA = await createUser("operator", {}, { name: "Search Op A" });
    const operatorB = await createUser("operator", {}, { name: "Search Op B" });
    const special = await createUser(
      "customer",
      {},
      { name: "A.B * Rao [Test]" },
    );
    const plain = await createUser("customer", {}, { name: "Plain Customer" });

    const specialRequest = await createApprovedRequest(
      admin,
      special,
      operatorA,
      { addressLine: "House 9, Road 2, Dhanmondi" },
    );
    const plainRequest = await createApprovedRequest(admin, plain, operatorA, {
      serviceAreaId: areas.Mirpur!.id,
      addressLine: "Flat 4B, Mirpur 10",
    });
    const foreign = await createApprovedRequest(admin, special, operatorB, {
      addressLine: "House 9, Road 2, Dhanmondi",
    });

    const byNumber = await authed(
      "get",
      `/api/operator/requests?q=${encodeURIComponent(
        specialRequest.requestNumber.toLowerCase().slice(3),
      )}`,
      operatorA.cookie,
    );
    expect(byNumber.status).toBe(200);
    expect(byNumber.body.data.map((row: { id: string }) => row.id)).toEqual([
      specialRequest.id,
    ]);

    const byName = await authed(
      "get",
      `/api/operator/requests?q=${encodeURIComponent("  a.b * rao  ")}`,
      operatorA.cookie,
    );
    expect(byName.status).toBe(200);
    expect(byName.body.data.map((row: { id: string }) => row.id)).toEqual([
      specialRequest.id,
    ]);

    const byAddress = await authed(
      "get",
      `/api/operator/requests?q=${encodeURIComponent("ROAD 2, dhanmondi")}`,
      operatorA.cookie,
    );
    expect(byAddress.status).toBe(200);
    expect(byAddress.body.data.map((row: { id: string }) => row.id)).toEqual([
      specialRequest.id,
    ]);
    expect(
      byAddress.body.data.map((row: { id: string }) => row.id),
    ).not.toContain(foreign.id);

    const literal = await authed(
      "get",
      `/api/operator/requests?q=${encodeURIComponent(".*")}`,
      operatorA.cookie,
    );
    expect(literal.status).toBe(200);
    expect(literal.body.data).toEqual([]);
    expect(literal.body.meta).toEqual({
      page: 1,
      limit: 10,
      total: 0,
      pages: 1,
    });

    const plainOnly = await authed(
      "get",
      `/api/operator/requests?q=${encodeURIComponent("mirpur 10")}`,
      operatorA.cookie,
    );
    expect(plainOnly.status).toBe(200);
    expect(plainOnly.body.data.map((row: { id: string }) => row.id)).toEqual([
      plainRequest.id,
    ]);
  });

  it("filters by status, sorts, paginates and validates the query strictly", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Filter" });
    const operatorA = await createUser("operator", {}, { name: "Filter Op" });
    const customer = await createUser("customer", {}, { name: "Filter Customer" });

    const approved = await createApprovedRequest(
      admin,
      customer,
      operatorA,
      { preferredDate: pickupDate(5) },
    );
    const scheduled = await createApprovedRequest(
      admin,
      customer,
      operatorA,
      { preferredDate: pickupDate(2) },
    );
    const collected = await createApprovedRequest(
      admin,
      customer,
      operatorA,
      { preferredDate: pickupDate(4) },
    );

    await setRequestFields(scheduled.id, { status: "SCHEDULED" });
    await setRequestFields(collected.id, {
      status: "COLLECTED",
      paymentStatus: "PENDING",
      finalFeePoisha: 5000,
    });

    const onlyScheduled = await authed(
      "get",
      "/api/operator/requests?status=SCHEDULED",
      operatorA.cookie,
    );
    expect(onlyScheduled.status).toBe(200);
    expect(onlyScheduled.body.data.map((row: { id: string }) => row.id)).toEqual(
      [scheduled.id],
    );
    expect(onlyScheduled.body.meta.total).toBe(1);

    const byPickupSoonest = await authed(
      "get",
      "/api/operator/requests?sortBy=preferredDate&sortOrder=asc",
      operatorA.cookie,
    );
    expect(byPickupSoonest.status).toBe(200);
    expect(
      byPickupSoonest.body.data.map((row: { id: string }) => row.id),
    ).toEqual([scheduled.id, collected.id, approved.id]);

    const byPickupLatest = await authed(
      "get",
      "/api/operator/requests?sortBy=preferredDate&sortOrder=desc",
      operatorA.cookie,
    );
    expect(
      byPickupLatest.body.data.map((row: { id: string }) => row.id),
    ).toEqual([approved.id, collected.id, scheduled.id]);

    const firstPage = await authed(
      "get",
      "/api/operator/requests?limit=2&page=1&sortBy=createdAt&sortOrder=asc",
      operatorA.cookie,
    );
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.meta).toEqual({
      page: 1,
      limit: 2,
      total: 3,
      pages: 2,
    });
    expect(
      firstPage.body.data.map((row: { id: string }) => row.id),
    ).toEqual([approved.id, scheduled.id]);

    const secondPage = await authed(
      "get",
      "/api/operator/requests?limit=2&page=2&sortBy=createdAt&sortOrder=asc",
      operatorA.cookie,
    );
    expect(secondPage.body.data.map((row: { id: string }) => row.id)).toEqual([
      collected.id,
    ]);

    const pastEnd = await authed(
      "get",
      "/api/operator/requests?limit=2&page=9",
      operatorA.cookie,
    );
    expect(pastEnd.status).toBe(200);
    expect(pastEnd.body.data).toEqual([]);
    expect(pastEnd.body.meta).toEqual({
      page: 9,
      limit: 2,
      total: 3,
      pages: 2,
    });

    const invalidQueries: Array<[string, string]> = [
      ["?serviceAreaId=" + areas.Dhanmondi!.id, ""],
      ["?status=BOGUS", "status"],
      ["?sortBy=operator", "sortBy"],
      ["?sortOrder=up", "sortOrder"],
      ["?limit=51", "limit"],
      ["?limit=0", "limit"],
      ["?page=0", "page"],
      ["?extra=1", ""],
    ];
    for (const [queryString, path] of invalidQueries) {
      const res = await authed(
        "get",
        `/api/operator/requests${queryString}`,
        operatorA.cookie,
      );
      expectValidationError(res, path);
    }
  });
});

describe("GET /api/operator/requests/:id detail", () => {
  it("returns the full assigned request detail with customer, pickup, items and timeline", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Detail" });
    const operator = await createUser("operator", {}, { name: "Detail Op" });
    const customer = await createUser("customer", {}, { name: "Detail Customer" });

    const created = await createApprovedRequest(admin, customer, operator, {
      items: [
        {
          categoryId: categories.plastic!.id,
          estimatedGrams: 1500,
          description: "Clean bottles",
        },
        {
          categoryId: categories.paper!.id,
          estimatedGrams: 2500,
          description: "Old newspapers",
        },
      ],
    });

    const res = await authed(
      "get",
      `/api/operator/requests/${created.id}`,
      operator.cookie,
    );
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expectKeys(res.body, ["data"]);
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data).toMatchObject({
      id: created.id,
      requestNumber: created.requestNumber,
      status: "APPROVED",
      paymentStatus: "UNPAID",
      customer: {
        id: customer.userId,
        name: "Detail Customer",
        email: customer.email,
        phone: "01712345678",
      },
      serviceArea: {
        id: areas.Dhanmondi!.id,
        name: "Dhanmondi",
        city: "Dhaka",
      },
      pickup: {
        addressLine: "House 12, Road 5, Dhanmondi",
        preferredDate: pickupDate(1),
        preferredTimeSlot: "MORNING",
        instructions: "Call on arrival at the gate",
      },
      estimatedFeePoisha: 6750,
      finalFeePoisha: null,
      schedule: null,
      collection: null,
      cancellation: null,
      paidAt: null,
      completedAt: null,
    });
    expect(typeof data.assignedAt).toBe("string");
    expect(data.items).toHaveLength(2);
    expectKeys(data.items[0], ITEM_KEYS);
    expect(data.items[0]).toMatchObject({
      category: {
        id: categories.plastic!.id,
        name: "Plastic",
        slug: "plastic",
      },
      unitPricePoishaPerKg: 2500,
      estimatedGrams: 1500,
      estimatedLineFeePoisha: 3750,
      description: "Clean bottles",
      processingStatus: "PENDING",
    });
    expect(data.timeline).toHaveLength(2);
    expect(data.timeline.map((entry: { type: string }) => entry.type)).toEqual([
      "CREATED",
      "APPROVED",
    ]);
    expectKeys(data.timeline[1], ["at", "byRole", "message", "type"]);
    expect(data.timeline[1].byRole).toBe("admin");

    const serialized = JSON.stringify(res.body);
    for (const forbidden of [
      "assignedBy",
      "byUser",
      "deleteUrl",
      "__v",
      "_id",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("returns 404 for foreign, unassigned, malformed and unknown request ids", async () => {
    const admin = await createUser("admin", {}, { name: "Admin 404" });
    const operatorA = await createUser("operator", {}, { name: "Owner 404" });
    const operatorB = await createUser("operator", {}, { name: "Foreign 404" });
    const customer = await createUser("customer");

    const owned = await createApprovedRequest(admin, customer, operatorA);
    const unassigned = await createRequest(customer);

    for (const cookie of [operatorB.cookie, operatorA.cookie]) {
      const candidates =
        cookie === operatorB.cookie
          ? [owned.id, unassigned.id, "not-an-id", new ObjectId().toString()]
          : [unassigned.id, "not-an-id", new ObjectId().toString()];
      for (const id of candidates) {
        const detail = await authed(
          "get",
          `/api/operator/requests/${id}`,
          cookie,
        );
        expect(detail.status).toBe(404);
        expect(detail.headers["cache-control"]).toBe("no-store");
        expect(detail.body.error.code).toBe("REQUEST_NOT_FOUND");

        const schedule = await authed(
          "post",
          schedulePath(id),
          cookie,
        ).send(scheduleBody());
        expect(schedule.status).toBe(404);
        expect(schedule.headers["cache-control"]).toBe("no-store");
        expect(schedule.body.error.code).toBe("REQUEST_NOT_FOUND");
      }
    }

    const unchanged = await dbRequest(owned.id);
    expect(unchanged?.status).toBe("APPROVED");
    expect(unchanged?.schedule ?? null).toBeNull();
    expect(
      (await allNotifications()).filter(
        (row) => String(row.type).startsWith("PICKUP_"),
      ),
    ).toHaveLength(0);
  });
});

describe("POST /api/operator/requests/:id/schedule", () => {
  it("confirms an APPROVED pickup, moves it to SCHEDULED, adds a timeline entry and notifies the customer", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Schedule" });
    const operator = await createUser("operator", {}, { name: "Schedule Op" });
    const customer = await createUser("customer", {}, { name: "Schedule Customer" });

    const created = await createApprovedRequest(admin, customer, operator, {
      preferredDate: pickupDate(1),
      preferredTimeSlot: "MORNING",
    });

    const body = {
      pickupDate: pickupDate(2),
      timeSlot: "AFTERNOON",
    };
    const res = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expectKeys(res.body, ["data"]);
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data.status).toBe("SCHEDULED");
    expectKeys(data.schedule, [
      "pickupDate",
      "scheduledAt",
      "timeSlot",
      "updatedAt",
    ]);
    expect(data.schedule).toMatchObject({
      pickupDate: body.pickupDate,
      timeSlot: "AFTERNOON",
    });
    expect(Number.isNaN(Date.parse(data.schedule.scheduledAt))).toBe(false);
    expect(Number.isNaN(Date.parse(data.schedule.updatedAt))).toBe(false);

    const expectedLabel = formatPickupScheduleLabel(
      body.pickupDate,
      "AFTERNOON",
    );
    expect(expectedLabel).toBe(
      `${new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(
        new Date(
          Date.UTC(
            Number(body.pickupDate.slice(0, 4)),
            Number(body.pickupDate.slice(5, 7)) - 1,
            Number(body.pickupDate.slice(8, 10)),
          ),
        ),
      )}, Afternoon (12:00–16:00)`,
    );

    const lastTimeline = data.timeline[data.timeline.length - 1];
    expect(lastTimeline).toMatchObject({
      type: "SCHEDULED",
      byRole: "operator",
      message: `Pickup scheduled for ${expectedLabel}.`,
    });

    const stored = await dbRequest(created.id);
    expect(stored?.status).toBe("SCHEDULED");
    expect(stored?.schedule).toMatchObject({
      pickupDate: body.pickupDate,
      timeSlot: "AFTERNOON",
      scheduledBy: new ObjectId(operator.userId),
      updatedBy: new ObjectId(operator.userId),
    });

    const customerNotifications = await notificationsFor(customer.userId);
    const scheduledNotifications = customerNotifications.filter(
      (row) => row.type === "PICKUP_SCHEDULED",
    );
    expect(scheduledNotifications).toHaveLength(1);
    expect(scheduledNotifications[0]).toMatchObject({
      type: "PICKUP_SCHEDULED",
      title: "Pickup scheduled",
      body: `${created.requestNumber} is scheduled for ${expectedLabel}.`,
      link: `/dashboard/requests/${created.id}`,
      readAt: null,
      dedupeKey: `PICKUP_SCHEDULED:${created.id}:${customer.userId}`,
    });
    const operatorPickupNotifications = (await notificationsFor(operator.userId))
      .filter((row) => String(row.type).startsWith("PICKUP_"));
    expect(operatorPickupNotifications).toHaveLength(0);
    const adminPickupNotifications = (await notificationsFor(admin.userId))
      .filter((row) => String(row.type).startsWith("PICKUP_"));
    expect(adminPickupNotifications).toHaveLength(0);

    // Customer and admin detail serializers expose the confirmed schedule.
    const customerDetail = await authed(
      "get",
      `/api/customer/requests/${created.id}`,
      customer.cookie,
    );
    expect(customerDetail.status).toBe(200);
    expect(customerDetail.body.data.status).toBe("SCHEDULED");
    expect(customerDetail.body.data.schedule).toEqual(data.schedule);
    expect(
      customerDetail.body.data.timeline[
        customerDetail.body.data.timeline.length - 1
      ],
    ).toMatchObject({ type: "SCHEDULED", byRole: "operator" });

    const adminDetail = await authed(
      "get",
      `/api/admin/requests/${created.id}`,
      admin.cookie,
    );
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.body.data.status).toBe("SCHEDULED");
    expect(adminDetail.body.data.schedule).toEqual(data.schedule);
  });

  it("validates the schedule body strictly, including past/impossible dates and injected fields", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Validate" });
    const operator = await createUser("operator", {}, { name: "Validate Op" });
    const customer = await createUser("customer");

    const created = await createApprovedRequest(admin, customer, operator);
    const before = await dbRequest(created.id);
    const notificationCountBefore = (await allNotifications()).length;

    const missing = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send({});
    expectValidationError(missing, "pickupDate");
    expectValidationError(missing, "timeSlot");

    const badFormat = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send(scheduleBody({ pickupDate: "28/12/2026" }));
    expectValidationError(badFormat, "pickupDate", "YYYY-MM-DD");

    const impossible = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send(scheduleBody({ pickupDate: "2026-02-31" }));
    expectValidationError(impossible, "pickupDate", "real calendar");

    const past = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send(scheduleBody({ pickupDate: pickupDate(-1) }));
    expectValidationError(past, "pickupDate", "past");

    const badSlot = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send(scheduleBody({ timeSlot: "MIDNIGHT" }));
    expectValidationError(badSlot, "timeSlot");

    const injected = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send({
      ...scheduleBody(),
      status: "COMPLETED",
      finalFeePoisha: 0,
      paymentStatus: "PAID",
      operatorId: new ObjectId().toString(),
    });
    expect(injected.status).toBe(422);
    expect(injected.headers["cache-control"]).toBe("no-store");
    expect(injected.body.error.code).toBe("VALIDATION_ERROR");

    const after = await dbRequest(created.id);
    expect(after).toEqual(before);
    expect((await allNotifications()).length).toBe(notificationCountBefore);
  });

  it("reschedules a SCHEDULED request, keeps status SCHEDULED, and notifies the customer for each change", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Reschedule" });
    const operator = await createUser("operator", {}, { name: "Reschedule Op" });
    const customer = await createUser("customer");

    const created = await createApprovedRequest(admin, customer, operator);
    const first = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send({ pickupDate: pickupDate(2), timeSlot: "MORNING" });
    expect(first.status).toBe(200);
    const firstSchedule = first.body.data.schedule as {
      pickupDate: string;
      timeSlot: string;
      scheduledAt: string;
      updatedAt: string;
    };

    const secondDate = pickupDate(4);
    const second = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send({ pickupDate: secondDate, timeSlot: "EVENING" });
    expect(second.status).toBe(200);
    expect(second.body.data.status).toBe("SCHEDULED");
    expect(second.body.data.schedule).toMatchObject({
      pickupDate: secondDate,
      timeSlot: "EVENING",
    });
    expect(second.body.data.schedule.scheduledAt).toBe(
      firstSchedule.scheduledAt,
    );
    const oldLabel = formatPickupScheduleLabel(pickupDate(2), "MORNING");
    const newLabel = formatPickupScheduleLabel(secondDate, "EVENING");
    const timeline = second.body.data.timeline as Array<{
      type: string;
      byRole: string;
      message: string;
    }>;
    expect(timeline.map((entry) => entry.type)).toEqual([
      "CREATED",
      "APPROVED",
      "SCHEDULED",
      "RESCHEDULED",
    ]);
    expect(timeline[3]).toMatchObject({
      type: "RESCHEDULED",
      byRole: "operator",
      message: `Pickup rescheduled from ${oldLabel} to ${newLabel}.`,
    });

    const stored = await dbRequest(created.id);
    expect(stored?.status).toBe("SCHEDULED");
    expect(stored?.schedule?.pickupDate).toBe(secondDate);
    expect(stored?.schedule?.timeSlot).toBe("EVENING");
    expect(String(stored?.schedule?.scheduledAt instanceof Date
      ? stored.schedule.scheduledAt.toISOString()
      : stored?.schedule?.scheduledAt)).toBe(firstSchedule.scheduledAt);

    const customerNotifications = await notificationsFor(customer.userId);
    const rescheduledRows = customerNotifications.filter(
      (row) => row.type === "PICKUP_RESCHEDULED",
    );
    expect(rescheduledRows).toHaveLength(1);
    expect(rescheduledRows[0]).toMatchObject({
      type: "PICKUP_RESCHEDULED",
      title: "Pickup rescheduled",
      body: `${created.requestNumber} has been rescheduled for ${newLabel}.`,
      link: `/dashboard/requests/${created.id}`,
    });
    expect(rescheduledRows[0]?.dedupeKey).toBe(
      `PICKUP_RESCHEDULED:${created.id}:${customer.userId}:${Date.parse(
        second.body.data.schedule.updatedAt,
      )}:${secondDate}:EVENING`,
    );

    // Saving the same schedule again is rejected and changes nothing.
    const unchanged = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send({ pickupDate: secondDate, timeSlot: "EVENING" });
    expectValidationError(unchanged, "pickupDate", "different");
    expect((await dbRequest(created.id))?.timeline).toHaveLength(4);
    expect(
      (await notificationsFor(customer.userId)).filter(
        (row) => row.type === "PICKUP_RESCHEDULED",
      ),
    ).toHaveLength(1);

    // A second genuine reschedule notifies the customer again.
    const thirdDate = pickupDate(5);
    const third = await authed(
      "post",
      schedulePath(created.id),
      operator.cookie,
    ).send({ pickupDate: thirdDate, timeSlot: "AFTERNOON" });
    expect(third.status).toBe(200);
    expect(third.body.data.status).toBe("SCHEDULED");
    expect(third.body.data.schedule).toMatchObject({
      pickupDate: thirdDate,
      timeSlot: "AFTERNOON",
    });
    const thirdLabel = formatPickupScheduleLabel(thirdDate, "AFTERNOON");
    const thirdTimeline = third.body.data.timeline as Array<{
      type: string;
      message: string;
    }>;
    expect(thirdTimeline[thirdTimeline.length - 1]).toMatchObject({
      type: "RESCHEDULED",
      message: `Pickup rescheduled from ${newLabel} to ${thirdLabel}.`,
    });
    const rescheduledAfter = (await notificationsFor(customer.userId)).filter(
      (row) => row.type === "PICKUP_RESCHEDULED",
    );
    expect(rescheduledAfter).toHaveLength(2);
    expect(
      new Set(rescheduledAfter.map((row) => row.dedupeKey)).size,
    ).toBe(2);
    expect(rescheduledAfter[1]?.body).toContain(thirdLabel);
  });

  it("rejects scheduling from every non-schedulable status without side effects", async () => {
    const operator = await createUser("operator", {}, { name: "States Op" });
    const customer = await createUser("customer");

    const nonSchedulable = [
      "REQUESTED",
      "REJECTED",
      "COLLECTED",
      "AWAITING_PAYMENT",
      "PAID",
      "COMPLETED",
      "CANCELLED",
    ] as const;

    for (const status of nonSchedulable) {
      const created = await createRequest(customer);
      await setRequestFields(created.id, {
        status,
        operator: new ObjectId(operator.userId),
      });
      const before = await dbRequest(created.id);

      const res = await authed(
        "post",
        schedulePath(created.id),
        operator.cookie,
      ).send(scheduleBody());
      expect(res.status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("REQUEST_NOT_SCHEDULABLE");

      const after = await dbRequest(created.id);
      expect(after).toEqual(before);
      expect(after?.schedule ?? null).toBeNull();
    }

    expect(
      (await allNotifications()).filter(
        (row) => String(row.type).startsWith("PICKUP_"),
      ),
    ).toHaveLength(0);
  });

  it("allows only one of two concurrent first schedules to win", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Race" });
    const operator = await createUser("operator", {}, { name: "Race Op" });
    const customer = await createUser("customer");

    const created = await createApprovedRequest(admin, customer, operator);
    const body = scheduleBody();

    const [first, second] = await Promise.all([
      authed("post", schedulePath(created.id), operator.cookie).send(body),
      authed("post", schedulePath(created.id), operator.cookie).send(body),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    const loserStatus = statuses.find((status) => status !== 200);
    expect([409, 422]).toContain(loserStatus);

    const stored = await dbRequest(created.id);
    expect(stored?.status).toBe("SCHEDULED");
    expect(stored?.schedule).toMatchObject({
      pickupDate: body.pickupDate,
      timeSlot: body.timeSlot,
    });
    const timeline = (stored?.timeline ?? []) as Array<{ type: string }>;
    expect(timeline.filter((entry) => entry.type === "SCHEDULED")).toHaveLength(
      1,
    );
    expect(timeline.filter((entry) => entry.type === "RESCHEDULED")).toHaveLength(
      0,
    );
    const customerPickupNotifications = (
      await notificationsFor(customer.userId)
    ).filter((row) => String(row.type).startsWith("PICKUP_"));
    expect(customerPickupNotifications).toHaveLength(1);
    expect(customerPickupNotifications[0]?.type).toBe("PICKUP_SCHEDULED");
  });

  it("keeps the schedule on admin reassignment and moves scheduling control to the new operator", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Reassign" });
    const operatorA = await createUser("operator", {}, { name: "Old Op" });
    const operatorB = await createUser("operator", {}, { name: "New Op" });
    const customer = await createUser("customer");

    const created = await createApprovedRequest(admin, customer, operatorA);
    const scheduledRes = await authed(
      "post",
      schedulePath(created.id),
      operatorA.cookie,
    ).send({ pickupDate: pickupDate(2), timeSlot: "MORNING" });
    expect(scheduledRes.status).toBe(200);

    const reassign = await authed(
      "post",
      `/api/admin/requests/${created.id}/reassign`,
      admin.cookie,
    ).send({ operatorId: operatorB.userId });
    expect(reassign.status).toBe(200);
    expect(reassign.body.data.status).toBe("SCHEDULED");
    expect(reassign.body.data.operator).toMatchObject({ id: operatorB.userId });
    expect(reassign.body.data.schedule).toMatchObject({
      pickupDate: pickupDate(2),
      timeSlot: "MORNING",
    });

    const oldDetail = await authed(
      "get",
      `/api/operator/requests/${created.id}`,
      operatorA.cookie,
    );
    expect(oldDetail.status).toBe(404);
    const oldSchedule = await authed(
      "post",
      schedulePath(created.id),
      operatorA.cookie,
    ).send({ pickupDate: pickupDate(3), timeSlot: "EVENING" });
    expect(oldSchedule.status).toBe(404);
    expect(oldSchedule.body.error.code).toBe("REQUEST_NOT_FOUND");

    const newList = await authed(
      "get",
      "/api/operator/requests",
      operatorB.cookie,
    );
    expect(newList.status).toBe(200);
    expect(newList.body.data.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ]);
    expect(newList.body.data[0].schedule).toMatchObject({
      pickupDate: pickupDate(2),
      timeSlot: "MORNING",
    });

    const reschedule = await authed(
      "post",
      schedulePath(created.id),
      operatorB.cookie,
    ).send({ pickupDate: pickupDate(3), timeSlot: "EVENING" });
    expect(reschedule.status).toBe(200);
    expect(reschedule.body.data.status).toBe("SCHEDULED");
    expect(reschedule.body.data.schedule).toMatchObject({
      pickupDate: pickupDate(3),
      timeSlot: "EVENING",
    });

    const rescheduledNotifications = (
      await notificationsFor(customer.userId)
    ).filter((row) => row.type === "PICKUP_RESCHEDULED");
    expect(rescheduledNotifications).toHaveLength(1);
    expect(rescheduledNotifications[0]?.body).toContain(
      formatPickupScheduleLabel(pickupDate(3), "EVENING"),
    );

    const oldNotifications = (
      await notificationsFor(operatorA.userId)
    ).filter((row) => String(row.type).startsWith("PICKUP_"));
    const newNotifications = (
      await notificationsFor(operatorB.userId)
    ).filter((row) => String(row.type).startsWith("PICKUP_"));
    expect(oldNotifications).toHaveLength(0);
    expect(newNotifications).toHaveLength(0);
  });
});
