import { ObjectId, type Db } from "mongodb";
import request from "supertest";
import { bearerFromSessionCookie } from "./helpers/auth.js";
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
import { CollectionRequestModel } from "../src/models/collection-request.js";
import { NotificationModel } from "../src/models/notification.js";
import { seedCatalog } from "../src/services/catalog-seed.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 20_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S18_SECRET_PASSWORD_9P4Q";
const TEMP_PASSWORD = "TempPass123";

let db: Db;
let emailCounter = 0;
let operatorCounter = 0;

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
  "createdAt",
  "customer",
  "estimatedFeePoisha",
  "finalFeePoisha",
  "id",
  "itemCount",
  "operator",
  "paymentStatus",
  "preferredDate",
  "preferredTimeSlot",
  "requestNumber",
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
  "operator",
  "paidAt",
  "paymentStatus",
  "pickup",
  "rejectedAt",
  "rejectionReason",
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
  const name = options.name ?? `S18 ${role} ${emailCounter}`;
  const email = String(
    overrides.email ?? `s18${role}${emailCounter}@example.com`,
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
  const auth = await bearerFromSessionCookie(app, cookie);
  const userId = String(res.body.user.id);
  if (role !== "customer") {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(userId) }, { $set: { role } });
  }
  return { cookie: auth, userId, email, name, role };
}

function authed(
  method: "get" | "post" | "patch" | "delete",
  path: string,
  cookie?: string,
) {
  const req = request(app)[method](path);
  if (cookie) req.set("Authorization", cookie);
  return req;
}

async function createOperator(
  adminCookie: string,
  overrides: Record<string, unknown> = {},
) {
  operatorCounter += 1;
  const body = {
    name: `Operator ${operatorCounter}`,
    email: `s18operator${operatorCounter}@example.com`,
    phone: "01712345678",
    temporaryPassword: TEMP_PASSWORD,
    ...overrides,
  };
  const res = await authed("post", "/api/admin/operators", adminCookie).send(body);
  expect(res.status).toBe(201);
  return res.body.data as {
    id: string;
    name: string;
    email: string;
    phone: string | null;
    image: string | null;
    active: boolean;
  };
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
  // Some upazila names repeat across districts (for example Mirpur in Dhaka
  // and Kushtia). Keep the Dhaka neighbourhood fixture for name lookups.
  areas = {};
  for (const row of areaRows) {
    const key = String(row.name);
    const isDhaka = String(row.city) === "Dhaka";
    if (key in areas && (areas[key]!.city === "Dhaka" || !isDhaka)) continue;
    areas[key] = {
      id: row._id.toString(),
      name: key,
      city: String(row.city),
      active: Boolean(row.active),
    };
  }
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

function approvePath(id: string) {
  return `/api/admin/requests/${id}/approve`;
}
function reassignPath(id: string) {
  return `/api/admin/requests/${id}/reassign`;
}
function rejectPath(id: string) {
  return `/api/admin/requests/${id}/reject`;
}
function cancelPath(id: string) {
  return `/api/admin/requests/${id}/cancel`;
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
  operatorCounter = 0;
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("admin requests access control", () => {
  it("requires an admin session for every route and disables caching", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Guard" });
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const requestId = new ObjectId().toString();
    const operatorId = new ObjectId().toString();

    const routes: Array<{
      method: "get" | "post";
      path: string;
      body?: Record<string, unknown>;
    }> = [
      { method: "get", path: "/api/admin/requests" },
      { method: "get", path: `/api/admin/requests/${requestId}` },
      {
        method: "post",
        path: approvePath(requestId),
        body: { operatorId },
      },
      {
        method: "post",
        path: reassignPath(requestId),
        body: { operatorId },
      },
      {
        method: "post",
        path: rejectPath(requestId),
        body: { reason: "Not eligible" },
      },
      {
        method: "post",
        path: cancelPath(requestId),
        body: { reason: "Duplicate" },
      },
    ];

    for (const route of routes) {
      const guest = await authed(route.method, route.path).send(route.body ?? {});
      expect(guest.status).toBe(401);
      expect(guest.headers["cache-control"]).toBe("no-store");
      expect(guest.body.error.code).toBe("UNAUTHENTICATED");

      for (const other of [customer, operator]) {
        const res = await authed(route.method, route.path, other.cookie).send(
          route.body ?? {},
        );
        expect(res.status).toBe(403);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.body.error.code).toBe("FORBIDDEN");
      }
    }

    const list = await authed("get", "/api/admin/requests", admin.cookie);
    expect(list.status).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(await allNotifications()).toHaveLength(0);
  });
});

describe("GET /api/admin/requests list, search, filters, sort and pagination", () => {
  it("lists every customer's requests with summaries and resolves operator names", async () => {
    const admin = await createUser("admin", {}, { name: "Admin List" });
    const alice = await createUser("customer", {}, { name: "Alice Rahman" });
    const bob = await createUser("customer", {}, { name: "Bob Karim" });
    const operator = await createOperator(admin.cookie, { name: "Nadia Operator" });

    const first = await createRequest(alice, {
      items: [
        { categoryId: categories.plastic!.id, estimatedGrams: 1500 },
        { categoryId: categories.paper!.id, estimatedGrams: 2500 },
      ],
    });
    const second = await createRequest(bob, {
      serviceAreaId: areas.Mirpur!.id,
      preferredTimeSlot: "EVENING",
      preferredDate: pickupDate(3),
    });
    await setRequestFields(first.id, {
      status: "APPROVED",
      operator: new ObjectId(operator.id),
      paymentStatus: "PENDING",
      finalFeePoisha: 7000,
    });
    await setRequestFields(second.id, { status: "REJECTED" });

    const res = await authed("get", "/api/admin/requests", admin.cookie);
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
      status: "REJECTED",
      paymentStatus: "UNPAID",
      customer: {
        name: "Bob Karim",
        email: bob.email,
        phone: "01712345678",
      },
      serviceArea: { name: "Mirpur", city: "Dhaka" },
      operator: null,
      estimatedFeePoisha: second.estimatedFeePoisha,
      finalFeePoisha: null,
      itemCount: 1,
      totalEstimatedGrams: 1500,
      preferredDate: pickupDate(3),
      preferredTimeSlot: "EVENING",
    });
    expect(oldest).toMatchObject({
      id: first.id,
      requestNumber: first.requestNumber,
      status: "APPROVED",
      paymentStatus: "PENDING",
      customer: { name: "Alice Rahman" },
      operator: { id: operator.id, name: "Nadia Operator" },
      estimatedFeePoisha: 6750,
      finalFeePoisha: 7000,
      itemCount: 2,
      totalEstimatedGrams: 4000,
    });
    expect(Number.isNaN(Date.parse(oldest.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(oldest.updatedAt))).toBe(false);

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

  it("searches literal case-insensitive request number OR customer name", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Search" });
    const special = await createUser(
      "customer",
      {},
      { name: "A.B * Rao [Test]" },
    );
    const plain = await createUser("customer", {}, { name: "Plain Customer" });

    const specialRequest = await createRequest(special);
    const plainRequest = await createRequest(plain);

    const byNumber = await authed(
      "get",
      `/api/admin/requests?q=${encodeURIComponent(
        specialRequest.requestNumber.toLowerCase().slice(3),
      )}`,
      admin.cookie,
    );
    expect(byNumber.status).toBe(200);
    expect(byNumber.body.data.map((row: { id: string }) => row.id)).toEqual([
      specialRequest.id,
    ]);

    const byName = await authed(
      "get",
      `/api/admin/requests?q=${encodeURIComponent("  a.b * rao  ")}`,
      admin.cookie,
    );
    expect(byName.status).toBe(200);
    expect(byName.body.data.map((row: { id: string }) => row.id)).toEqual([
      specialRequest.id,
    ]);

    // Regex metacharacters are literal; ".*" matches nothing, not everything.
    const literal = await authed(
      "get",
      `/api/admin/requests?q=${encodeURIComponent(".*")}`,
      admin.cookie,
    );
    expect(literal.status).toBe(200);
    expect(literal.body.data).toEqual([]);
    expect(literal.body.meta).toEqual({ page: 1, limit: 10, total: 0, pages: 1 });

    const all = await authed("get", "/api/admin/requests", admin.cookie);
    expect(all.body.data.map((row: { id: string }) => row.id).sort()).toEqual(
      [specialRequest.id, plainRequest.id].sort(),
    );
  });

  it("filters by status, payment status and service area", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Filter" });
    const customer = await createUser("customer", {}, { name: "Filter Customer" });
    const one = await createRequest(customer);
    const two = await createRequest(customer, {
      serviceAreaId: areas.Mirpur!.id,
    });
    const three = await createRequest(customer, {
      serviceAreaId: areas.Mirpur!.id,
    });
    await setRequestFields(one.id, { status: "APPROVED", paymentStatus: "PAID" });
    await setRequestFields(two.id, { status: "APPROVED", paymentStatus: "UNPAID" });
    await setRequestFields(three.id, { status: "REJECTED", paymentStatus: "UNPAID" });

    const ids = (res: request.Response) =>
      res.body.data.map((row: { id: string }) => row.id);

    const byStatus = await authed(
      "get",
      "/api/admin/requests?status=APPROVED",
      admin.cookie,
    );
    expect(byStatus.status).toBe(200);
    expect(ids(byStatus).sort()).toEqual([one.id, two.id].sort());

    const byPayment = await authed(
      "get",
      "/api/admin/requests?paymentStatus=UNPAID",
      admin.cookie,
    );
    expect(byPayment.status).toBe(200);
    expect(ids(byPayment).sort()).toEqual([two.id, three.id].sort());

    const byArea = await authed(
      "get",
      `/api/admin/requests?serviceAreaId=${areas.Mirpur!.id}`,
      admin.cookie,
    );
    expect(byArea.status).toBe(200);
    expect(ids(byArea).sort()).toEqual([two.id, three.id].sort());

    const combined = await authed(
      "get",
      `/api/admin/requests?status=APPROVED&paymentStatus=UNPAID&serviceAreaId=${areas.Mirpur!.id}`,
      admin.cookie,
    );
    expect(combined.status).toBe(200);
    expect(ids(combined)).toEqual([two.id]);
    expect(combined.body.meta.total).toBe(1);
  });

  it("sorts by createdAt, preferredDate and updatedAt with asc/desc and paginates", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Sort" });
    const customer = await createUser("customer", {}, { name: "Sort Customer" });

    const rows = [];
    for (const offset of [4, 1, 3]) {
      rows.push(
        await createRequest(customer, { preferredDate: pickupDate(offset) }),
      );
    }
    const base = new Date("2026-01-01T00:00:00.000Z");
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      await db.collection("collectionrequests").updateOne(
        { _id: new ObjectId(row.id) },
        {
          $set: {
            createdAt: new Date(base.getTime() + index * 1000),
            updatedAt: new Date(base.getTime() + index * 10_000),
          },
        },
      );
    }

    const ids = (res: request.Response) =>
      res.body.data.map((row: { id: string }) => row.id);

    const byCreatedDesc = await authed(
      "get",
      "/api/admin/requests?sortBy=createdAt&sortOrder=desc",
      admin.cookie,
    );
    expect(ids(byCreatedDesc)).toEqual([rows[2]!.id, rows[1]!.id, rows[0]!.id]);

    const byCreatedAsc = await authed(
      "get",
      "/api/admin/requests?sortBy=createdAt&sortOrder=asc",
      admin.cookie,
    );
    expect(ids(byCreatedAsc)).toEqual([rows[0]!.id, rows[1]!.id, rows[2]!.id]);

    const byDate = await authed(
      "get",
      "/api/admin/requests?sortBy=preferredDate&sortOrder=asc",
      admin.cookie,
    );
    expect(ids(byDate)).toEqual([rows[1]!.id, rows[2]!.id, rows[0]!.id]);

    const byUpdated = await authed(
      "get",
      "/api/admin/requests?sortBy=updatedAt&sortOrder=desc",
      admin.cookie,
    );
    expect(ids(byUpdated)).toEqual([rows[2]!.id, rows[1]!.id, rows[0]!.id]);

    const pageTwo = await authed(
      "get",
      "/api/admin/requests?limit=2&page=2&sortBy=createdAt&sortOrder=asc",
      admin.cookie,
    );
    expect(pageTwo.status).toBe(200);
    expect(ids(pageTwo)).toEqual([rows[2]!.id]);
    expect(pageTwo.body.meta).toEqual({
      page: 2,
      limit: 2,
      total: 3,
      pages: 2,
    });

    const pastEnd = await authed(
      "get",
      "/api/admin/requests?limit=2&page=9",
      admin.cookie,
    );
    expect(pastEnd.status).toBe(200);
    expect(pastEnd.body.data).toEqual([]);
    expect(pastEnd.body.meta).toEqual({
      page: 9,
      limit: 2,
      total: 3,
      pages: 2,
    });

    const maxLimit = await authed(
      "get",
      "/api/admin/requests?limit=50",
      admin.cookie,
    );
    expect(maxLimit.status).toBe(200);
    expect(maxLimit.body.meta.limit).toBe(50);
  });

  it("validates the query strictly", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Query" });
    const cases: Array<[string, string]> = [
      ["?page=0", "page"],
      ["?page=abc", "page"],
      ["?page=10001", "page"],
      ["?limit=0", "limit"],
      ["?limit=51", "limit"],
      ["?limit=1.5", "limit"],
      [`?q=${"a".repeat(101)}`, "q"],
      ["?status=UNKNOWN", "status"],
      ["?paymentStatus=UNKNOWN", "paymentStatus"],
      ["?sortBy=total", "sortBy"],
      ["?sortOrder=sideways", "sortOrder"],
      ["?serviceAreaId=bad", "serviceAreaId"],
      ["?extra=1", ""],
    ];
    for (const [query, path] of cases) {
      const res = await authed(
        "get",
        `/api/admin/requests${query}`,
        admin.cookie,
      );
      expect(res.status).toBe(422);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      if (path) {
        expect(
          fieldErrors(res).some((field) => field.path === path),
          `expected error for ${path} in ${query}`,
        ).toBe(true);
      }
    }
  });
});

describe("GET /api/admin/requests/:id detail", () => {
  it("returns the full admin detail and 404 for malformed or unknown ids", async () => {
    const admin = await createUser("admin", {}, { name: "Admin Detail" });
    const customer = await createUser("customer", {}, { name: "Detail Customer" });
    const operator = await createOperator(admin.cookie, { name: "Detail Operator" });
    const created = await createRequest(customer, {
      addressLine: "Flat 4B, Road 11, Banani",
      instructions: "Ring the bell twice",
      items: [
        {
          categoryId: categories.plastic!.id,
          estimatedGrams: 1500,
          description: "Clean bottles",
        },
        { categoryId: categories.paper!.id, estimatedGrams: 2500 },
      ],
    });
    await setRequestFields(created.id, {
      status: "APPROVED",
      operator: new ObjectId(operator.id),
      assignedAt: new Date("2026-01-02T00:00:00.000Z"),
      paymentStatus: "PENDING",
      finalFeePoisha: 5100,
    });

    const res = await authed(
      "get",
      `/api/admin/requests/${created.id}`,
      admin.cookie,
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
      paymentStatus: "PENDING",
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
        addressLine: "Flat 4B, Road 11, Banani",
        preferredDate: pickupDate(1),
        preferredTimeSlot: "MORNING",
        instructions: "Ring the bell twice",
      },
      estimatedFeePoisha: 6750,
      finalFeePoisha: 5100,
      assignedAt: "2026-01-02T00:00:00.000Z",
      collection: null,
      rejectionReason: null,
      rejectedAt: null,
      cancellation: null,
      paidAt: null,
      completedAt: null,
    });
    expectKeys(data.operator, [
      "active",
      "email",
      "id",
      "image",
      "name",
      "phone",
    ]);
    expect(data.operator).toMatchObject({
      id: operator.id,
      name: "Detail Operator",
      email: operator.email,
      phone: "01712345678",
      image: null,
      active: true,
    });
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
      recyclingCenter: null,
    });
    expect(data.items[1]).toMatchObject({
      category: { slug: "paper" },
      estimatedGrams: 2500,
      estimatedLineFeePoisha: 3000,
      description: null,
    });
    expect(data.timeline).toHaveLength(1);
    expectKeys(data.timeline[0], ["at", "byRole", "message", "type"]);
    expect(data.timeline[0]).toMatchObject({ type: "CREATED" });

    const serialized = JSON.stringify(res.body);
    for (const forbidden of [
      "assignedBy",
      "byUser",
      "processedBy",
      "collectedBy",
      "deleteUrl",
      "__v",
      "_id",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    for (const id of ["nope", new ObjectId().toString()]) {
      const missing = await authed(
        "get",
        `/api/admin/requests/${id}`,
        admin.cookie,
      );
      expect(missing.status).toBe(404);
      expect(missing.headers["cache-control"]).toBe("no-store");
      expect(missing.body.error.code).toBe("REQUEST_NOT_FOUND");
    }
  });
});

describe("POST /api/admin/requests/:id/approve", () => {
  it("approves and assigns an active operator, appends timeline and notifies customer and operator", async () => {
    const admin = await createUser("admin", {}, { name: "Approve Admin" });
    const otherAdmin = await createUser("admin", {}, { name: "Other Admin" });
    const customer = await createUser("customer", {}, { name: "Approve Customer" });
    const operator = await createOperator(admin.cookie, { name: "Approve Operator" });
    const created = await createRequest(customer, {
      items: [
        { categoryId: categories.plastic!.id, estimatedGrams: 1500 },
        { categoryId: categories.paper!.id, estimatedGrams: 2500 },
      ],
    });
    const before = await dbRequest(created.id);
    await db.collection("notifications").deleteMany({});

    const res = await authed(
      "post",
      approvePath(created.id),
      admin.cookie,
    ).send({ operatorId: operator.id });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data).toMatchObject({
      id: created.id,
      status: "APPROVED",
      paymentStatus: "UNPAID",
      estimatedFeePoisha: 6750,
      finalFeePoisha: null,
      operator: {
        id: operator.id,
        name: "Approve Operator",
        email: operator.email,
        phone: "01712345678",
        image: null,
        active: true,
      },
      rejectionReason: null,
      cancellation: null,
    });
    expect(Number.isNaN(Date.parse(data.assignedAt))).toBe(false);
    expect(data.timeline).toHaveLength(2);
    expect(data.timeline[1]).toMatchObject({
      type: "APPROVED",
      byRole: "admin",
      message: "Request approved and assigned to Approve Operator.",
    });

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("APPROVED");
    expect(raw?.operator).toEqual(new ObjectId(operator.id));
    expect(raw?.assignedAt).toEqual(new Date(data.assignedAt));
    expect(raw?.assignedBy).toEqual(new ObjectId(admin.userId));
    expect(raw?.customerSnapshot).toEqual(before?.customerSnapshot);
    expect(raw?.estimatedFeePoisha).toBe(before?.estimatedFeePoisha);
    expect(raw?.items).toEqual(before?.items);
    expect(raw?.paymentStatus).toBe("UNPAID");

    const customerRows = await notificationsFor(customer.userId);
    expect(customerRows).toHaveLength(1);
    expect(customerRows[0]).toMatchObject({
      type: "REQUEST_APPROVED",
      title: "Your pickup request was approved",
      link: `/dashboard/requests/${created.id}`,
      dedupeKey: `REQUEST_APPROVED:${created.id}:${customer.userId}`,
      readAt: null,
    });
    expect(String(customerRows[0]!.body)).toContain("Approve Operator");
    const operatorRows = await notificationsFor(operator.id);
    expect(operatorRows).toHaveLength(1);
    expect(operatorRows[0]).toMatchObject({
      type: "REQUEST_APPROVED",
      title: "New pickup assigned",
      link: `/operator/requests/${created.id}`,
      dedupeKey: `REQUEST_APPROVED:${created.id}:${operator.id}`,
      readAt: null,
    });
    expect(await notificationsFor(admin.userId)).toHaveLength(0);
    expect(await notificationsFor(otherAdmin.userId)).toHaveLength(0);
    expect(await allNotifications()).toHaveLength(2);

    // Replaying the action and attempting to approve a non-REQUESTED request conflict.
    const replay = await authed(
      "post",
      approvePath(created.id),
      admin.cookie,
    ).send({ operatorId: operator.id });
    expect(replay.status).toBe(409);
    expect(replay.headers["cache-control"]).toBe("no-store");
    expect(replay.body.error.code).toBe("REQUEST_NOT_APPROVABLE");
    expect(await allNotifications()).toHaveLength(2);
  });

  it("rejects inactive, non-operator, unknown and malformed operators plus client-injected fields", async () => {
    const admin = await createUser("admin", {}, { name: "Approve Validate" });
    const customer = await createUser("customer", {}, { name: "Validate Customer" });
    const active = await createOperator(admin.cookie, { name: "Active Operator" });
    const deactivated = await createOperator(admin.cookie, { name: "Disabled Operator" });
    const disableRes = await authed(
      "post",
      `/api/admin/operators/${deactivated.id}/deactivate`,
      admin.cookie,
    );
    expect(disableRes.status).toBe(200);
    const created = await createRequest(customer);
    const snapshotBefore = await dbRequest(created.id);
    await db.collection("notifications").deleteMany({});

    for (const operatorId of [
      "not-an-id",
      new ObjectId().toString(),
      customer.userId,
      admin.userId,
      deactivated.id,
    ]) {
      const res = await authed(
        "post",
        approvePath(created.id),
        admin.cookie,
      ).send({ operatorId });
      expectValidationError(
        res,
        "operatorId",
        operatorId === "not-an-id" ? "identifier" : "active operator",
      );
    }

    const missing = await authed(
      "post",
      approvePath(created.id),
      admin.cookie,
    ).send({});
    expectValidationError(missing, "operatorId");

    const injected = await authed(
      "post",
      approvePath(created.id),
      admin.cookie,
    ).send({
      operatorId: active.id,
      status: "COMPLETED",
      estimatedFeePoisha: 1,
      finalFeePoisha: 0,
      paymentStatus: "PAID",
      operator: "someone-else",
    });
    expect(injected.status).toBe(422);
    expect(injected.body.error.code).toBe("VALIDATION_ERROR");

    const badBody = await authed(
      "post",
      approvePath(created.id),
      admin.cookie,
    ).send({ operatorId: [active.id] });
    expect(badBody.status).toBe(422);

    const unchanged = await dbRequest(created.id);
    expect(unchanged).toEqual(snapshotBefore);
    expect(await allNotifications()).toHaveLength(0);

    for (const id of ["nope", new ObjectId().toString()]) {
      const res = await authed(
        "post",
        approvePath(id),
        admin.cookie,
      ).send({ operatorId: active.id });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("REQUEST_NOT_FOUND");
    }

    // Other statuses cannot be approved.
    for (const status of [
      "REJECTED",
      "CANCELLED",
      "SCHEDULED",
      "COLLECTED",
      "AWAITING_PAYMENT",
      "PAID",
      "COMPLETED",
    ]) {
      await setRequestFields(created.id, { status });
      const res = await authed(
        "post",
        approvePath(created.id),
        admin.cookie,
      ).send({ operatorId: active.id });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("REQUEST_NOT_APPROVABLE");
    }
  });

  it("lets only one concurrent approval win and notifies only the winner's recipients", async () => {
    const admin = await createUser("admin", {}, { name: "Race Admin" });
    const customer = await createUser("customer", {}, { name: "Race Customer" });
    const opA = await createOperator(admin.cookie, { name: "Race Operator A" });
    const opB = await createOperator(admin.cookie, { name: "Race Operator B" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    const [a, b] = await Promise.all([
      authed("post", approvePath(created.id), admin.cookie).send({
        operatorId: opA.id,
      }),
      authed("post", approvePath(created.id), admin.cookie).send({
        operatorId: opB.id,
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 200 ? b : a;
    expect(loser.body.error.code).toBe("REQUEST_NOT_APPROVABLE");

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("APPROVED");
    const winnerId = raw?.operator?.toString();
    expect([opA.id, opB.id]).toContain(winnerId);
    expect(raw?.timeline.filter((entry: { type: string }) => entry.type === "APPROVED")).toHaveLength(1);

    const rows = await allNotifications();
    expect(rows).toHaveLength(2);
    const recipients = rows.map((row) => row.user.toString()).sort();
    expect(recipients).toEqual(
      [customer.userId, String(winnerId)].sort(),
    );
  });
});

describe("POST /api/admin/requests/:id/reassign", () => {
  async function approvedFixture() {
    const admin = await createUser("admin", {}, { name: "Reassign Admin" });
    const customer = await createUser("customer", {}, { name: "Reassign Customer" });
    const opOne = await createOperator(admin.cookie, { name: "First Operator" });
    const opTwo = await createOperator(admin.cookie, { name: "Second Operator" });
    const created = await createRequest(customer);
    const approve = await authed(
      "post",
      approvePath(created.id),
      admin.cookie,
    ).send({ operatorId: opOne.id });
    expect(approve.status).toBe(200);
    return { admin, customer, opOne, opTwo, created };
  }

  it("reassigns an APPROVED request to a new active operator and notifies customer, new and previous operator", async () => {
    const { admin, customer, opOne, opTwo, created } = await approvedFixture();
    const before = await dbRequest(created.id);

    await db.collection("notifications").deleteMany({});
    const res = await authed(
      "post",
      reassignPath(created.id),
      admin.cookie,
    ).send({ operatorId: opTwo.id });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data.status).toBe("APPROVED");
    expect(data.operator).toMatchObject({
      id: opTwo.id,
      name: "Second Operator",
      email: opTwo.email,
      active: true,
    });
    expect(data.assignedAt).not.toBe(before?.assignedAt?.toISOString());
    expect(data.timeline).toHaveLength(3);
    expect(data.timeline[2]).toMatchObject({
      type: "REASSIGNED",
      byRole: "admin",
      message: "Reassigned from First Operator to Second Operator.",
    });

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("APPROVED");
    expect(raw?.operator).toEqual(new ObjectId(opTwo.id));
    expect(raw?.assignedBy).toEqual(new ObjectId(admin.userId));
    expect(raw?.assignedAt).toEqual(new Date(data.assignedAt));

    const customerRows = await notificationsFor(customer.userId);
    expect(customerRows).toHaveLength(1);
    expect(customerRows[0]).toMatchObject({
      type: "REQUEST_REASSIGNED",
      title: "Your pickup was reassigned",
      link: `/dashboard/requests/${created.id}`,
      dedupeKey: `REQUEST_REASSIGNED:${created.id}:${customer.userId}`,
    });
    expect(String(customerRows[0]!.body)).toContain("Second Operator");

    const newOperatorRows = await notificationsFor(opTwo.id);
    expect(newOperatorRows).toHaveLength(1);
    expect(newOperatorRows[0]).toMatchObject({
      type: "REQUEST_REASSIGNED",
      title: "Pickup reassigned to you",
      link: `/operator/requests/${created.id}`,
      dedupeKey: `REQUEST_REASSIGNED:${created.id}:${opTwo.id}`,
    });
    expect(String(newOperatorRows[0]!.body)).toContain("now assigned to you");

    const previousRows = await notificationsFor(opOne.id);
    expect(previousRows).toHaveLength(1);
    expect(previousRows[0]).toMatchObject({
      type: "REQUEST_REASSIGNED",
      title: "Pickup reassigned",
      link: `/operator/requests/${created.id}`,
      dedupeKey: `REQUEST_REASSIGNED:${created.id}:${opOne.id}`,
    });
    expect(String(previousRows[0]!.body)).toContain("no longer assigned");

    expect(await notificationsFor(admin.userId)).toHaveLength(0);
    expect(await allNotifications()).toHaveLength(3);

    // Same operator is rejected as a field validation error and changes nothing.
    const same = await authed(
      "post",
      reassignPath(created.id),
      admin.cookie,
    ).send({ operatorId: opTwo.id });
    expectValidationError(same, "operatorId", "different operator");
    expect((await dbRequest(created.id))?.operator).toEqual(new ObjectId(opTwo.id));
  });

  it("allows reassignment while SCHEDULED and keeps the status", async () => {
    const { admin, opOne, opTwo, created } = await approvedFixture();
    await setRequestFields(created.id, {
      status: "SCHEDULED",
      "pickup.preferredDate": pickupDate(2),
    });

    const res = await authed(
      "post",
      reassignPath(created.id),
      admin.cookie,
    ).send({ operatorId: opTwo.id });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("SCHEDULED");
    expect(res.body.data.operator.id).toBe(opTwo.id);
    expect(res.body.data.pickup.preferredDate).toBe(pickupDate(2));
    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("SCHEDULED");
    expect(raw?.operator).toEqual(new ObjectId(opTwo.id));
    expect(raw?.operator).not.toEqual(new ObjectId(opOne.id));
  });

  it("rejects reassignment outside APPROVED/SCHEDULED, invalid operators and injected fields", async () => {
    const { admin, customer, opOne, opTwo, created } = await approvedFixture();
    const deactivated = await createOperator(admin.cookie, { name: "Disabled Reassign" });
    expect(
      (
        await authed(
          "post",
          `/api/admin/operators/${deactivated.id}/deactivate`,
          admin.cookie,
        )
      ).status,
    ).toBe(200);

    for (const operatorId of [
      "not-an-id",
      new ObjectId().toString(),
      customer.userId,
      admin.userId,
      deactivated.id,
    ]) {
      const res = await authed(
        "post",
        reassignPath(created.id),
        admin.cookie,
      ).send({ operatorId });
      expectValidationError(
        res,
        "operatorId",
        operatorId === "not-an-id" ? "identifier" : "active operator",
      );
    }

    const injected = await authed(
      "post",
      reassignPath(created.id),
      admin.cookie,
    ).send({
      operatorId: opTwo.id,
      status: "CANCELLED",
      operator: "x",
    });
    expect(injected.status).toBe(422);
    expect((await dbRequest(created.id))?.operator).toEqual(new ObjectId(opOne.id));

    for (const status of [
      "REQUESTED",
      "REJECTED",
      "CANCELLED",
      "COLLECTED",
      "AWAITING_PAYMENT",
      "PAID",
      "COMPLETED",
    ]) {
      await setRequestFields(created.id, {
        status,
        operator: new ObjectId(opOne.id),
      });
      const res = await authed(
        "post",
        reassignPath(created.id),
        admin.cookie,
      ).send({ operatorId: opTwo.id });
      expect(res.status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("REQUEST_NOT_REASSIGNABLE");
    }

    for (const id of ["nope", new ObjectId().toString()]) {
      const res = await authed(
        "post",
        reassignPath(id),
        admin.cookie,
      ).send({ operatorId: opTwo.id });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("REQUEST_NOT_FOUND");
    }
  });

  it("lets only one concurrent reassignment win", async () => {
    const { admin, customer, opTwo, created } = await approvedFixture();
    const opThree = await createOperator(admin.cookie, { name: "Third Operator" });
    await db.collection("notifications").deleteMany({});

    const [a, b] = await Promise.all([
      authed("post", reassignPath(created.id), admin.cookie).send({
        operatorId: opTwo.id,
      }),
      authed("post", reassignPath(created.id), admin.cookie).send({
        operatorId: opThree.id,
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 200 ? b : a;
    expect(loser.body.error.code).toBe("REQUEST_NOT_REASSIGNABLE");

    const raw = await dbRequest(created.id);
    expect([opTwo.id, opThree.id]).toContain(raw?.operator?.toString());
    expect(raw?.timeline.filter((entry: { type: string }) => entry.type === "REASSIGNED")).toHaveLength(1);
    // 3 expected recipients for the winning reassign: customer, new, previous.
    const rows = await allNotifications();
    expect(rows).toHaveLength(3);
    expect(rows.some((row) => row.user.toString() === customer.userId)).toBe(true);
  });
});

describe("POST /api/admin/requests/:id/reject", () => {
  it("rejects a REQUESTED request with a trimmed reason, stores it and notifies only the customer", async () => {
    const admin = await createUser("admin", {}, { name: "Reject Admin" });
    const customer = await createUser("customer", {}, { name: "Reject Customer" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    const res = await authed(
      "post",
      rejectPath(created.id),
      admin.cookie,
    ).send({ reason: "  Category is not accepted in this area.  " });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data).toMatchObject({
      id: created.id,
      status: "REJECTED",
      paymentStatus: "UNPAID",
      rejectionReason: "Category is not accepted in this area.",
      operator: null,
      cancellation: null,
    });
    expect(Number.isNaN(Date.parse(data.rejectedAt))).toBe(false);
    expect(data.timeline).toHaveLength(2);
    expect(data.timeline[1]).toMatchObject({
      type: "REJECTED",
      byRole: "admin",
      message: "Request rejected by admin.",
    });

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("REJECTED");
    expect(raw?.rejectionReason).toBe("Category is not accepted in this area.");
    expect(raw?.rejectedAt).toEqual(new Date(data.rejectedAt));
    expect(raw?.operator).toBeNull();

    const customerRows = await notificationsFor(customer.userId);
    expect(customerRows).toHaveLength(1);
    expect(customerRows[0]).toMatchObject({
      type: "REQUEST_REJECTED",
      title: "Your pickup request was rejected",
      link: `/dashboard/requests/${created.id}`,
      dedupeKey: `REQUEST_REJECTED:${created.id}:${customer.userId}`,
    });
    expect(String(customerRows[0]!.body)).toContain(
      "Category is not accepted in this area.",
    );
    expect(await notificationsFor(admin.userId)).toHaveLength(0);
    expect(await allNotifications()).toHaveLength(1);

    const replay = await authed(
      "post",
      rejectPath(created.id),
      admin.cookie,
    ).send({ reason: "Again" });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe("REQUEST_NOT_REJECTABLE");
    expect(await allNotifications()).toHaveLength(1);
  });

  it("validates the reason and body strictly, and rejects non-REQUESTED statuses", async () => {
    const admin = await createUser("admin", {}, { name: "Reject Validate" });
    const customer = await createUser("customer", {}, { name: "Reject Validate Customer" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    for (const body of [
      {},
      { reason: "" },
      { reason: "   " },
      { reason: "x".repeat(1001) },
      { reason: 42 },
      { reason: "Valid reason", status: "CANCELLED" },
      { reason: "Valid reason", rejectedAt: "2026-01-01" },
    ]) {
      const res = await authed(
        "post",
        rejectPath(created.id),
        admin.cookie,
      ).send(body);
      expect(res.status).toBe(422);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      if (body.reason === undefined || body.reason === "") {
        expect(
          fieldErrors(res).some((field) => field.path === "reason"),
        ).toBe(true);
      }
    }

    const unchanged = await dbRequest(created.id);
    expect(unchanged?.status).toBe("REQUESTED");
    expect(unchanged?.rejectionReason).toBeNull();

    const maxReason = "r".repeat(1000);
    const ok = await authed(
      "post",
      rejectPath(created.id),
      admin.cookie,
    ).send({ reason: maxReason });
    expect(ok.status).toBe(200);
    expect(ok.body.data.rejectionReason).toBe(maxReason);

    for (const id of ["nope", new ObjectId().toString()]) {
      const res = await authed(
        "post",
        rejectPath(id),
        admin.cookie,
      ).send({ reason: "Missing" });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("REQUEST_NOT_FOUND");
    }

    const second = await createRequest(customer);
    for (const status of [
      "APPROVED",
      "SCHEDULED",
      "COLLECTED",
      "AWAITING_PAYMENT",
      "PAID",
      "COMPLETED",
      "CANCELLED",
    ]) {
      await setRequestFields(second.id, { status });
      const res = await authed(
        "post",
        rejectPath(second.id),
        admin.cookie,
      ).send({ reason: "Too late" });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("REQUEST_NOT_REJECTABLE");
    }
  });

  it("lets only one concurrent rejection win and notifies the customer once", async () => {
    const admin = await createUser("admin", {}, { name: "Reject Race Admin" });
    const customer = await createUser("customer", {}, { name: "Reject Race Customer" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    const [a, b] = await Promise.all([
      authed("post", rejectPath(created.id), admin.cookie).send({
        reason: "First reason",
      }),
      authed("post", rejectPath(created.id), admin.cookie).send({
        reason: "Second reason",
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 200 ? b : a;
    expect(loser.body.error.code).toBe("REQUEST_NOT_REJECTABLE");

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("REJECTED");
    expect(["First reason", "Second reason"]).toContain(raw?.rejectionReason);
    expect(await notificationsFor(customer.userId)).toHaveLength(1);
  });
});

describe("POST /api/admin/requests/:id/cancel", () => {
  it("cancels a REQUESTED request before assignment and notifies only the customer", async () => {
    const admin = await createUser("admin", {}, { name: "Cancel Admin" });
    const customer = await createUser("customer", {}, { name: "Cancel Customer" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    const res = await authed(
      "post",
      cancelPath(created.id),
      admin.cookie,
    ).send({ reason: "  Duplicate submission  " });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data).toMatchObject({
      id: created.id,
      status: "CANCELLED",
      paymentStatus: "UNPAID",
      operator: null,
      rejectionReason: null,
    });
    expect(data.cancellation).toMatchObject({
      byRole: "admin",
      reason: "Duplicate submission",
    });
    expect(Number.isNaN(Date.parse(data.cancellation.at))).toBe(false);
    expect(data.timeline).toHaveLength(2);
    expect(data.timeline[1]).toMatchObject({
      type: "CANCELLED",
      byRole: "admin",
      message: "Cancelled by admin.",
    });

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("CANCELLED");
    expect(raw?.cancellation).toMatchObject({
      byRole: "admin",
      reason: "Duplicate submission",
    });
    expect(raw?.cancellation?.byUser).toEqual(new ObjectId(admin.userId));
    expect(raw?.cancellation?.at).toEqual(new Date(data.cancellation.at));

    const customerRows = await notificationsFor(customer.userId);
    expect(customerRows).toHaveLength(1);
    expect(customerRows[0]).toMatchObject({
      type: "REQUEST_CANCELLED",
      title: "Your pickup request was cancelled",
      link: `/dashboard/requests/${created.id}`,
      dedupeKey: `REQUEST_CANCELLED:${created.id}:${customer.userId}`,
    });
    expect(String(customerRows[0]!.body)).toContain("Duplicate submission");
    expect(await notificationsFor(admin.userId)).toHaveLength(0);
    expect(await allNotifications()).toHaveLength(1);

    const replay = await authed(
      "post",
      cancelPath(created.id),
      admin.cookie,
    ).send({ reason: "Again" });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe("REQUEST_NOT_CANCELLABLE");
    expect(await allNotifications()).toHaveLength(1);
  });

  it("cancels APPROVED and SCHEDULED requests, notifies the assigned operator, and keeps the actor excluded", async () => {
    const admin = await createUser("admin", {}, { name: "Cancel Assigned Admin" });
    const customer = await createUser("customer", {}, { name: "Cancel Assigned Customer" });
    const operator = await createOperator(admin.cookie, { name: "Cancel Operator" });

    for (const status of ["APPROVED", "SCHEDULED"] as const) {
      await db.collection("notifications").deleteMany({});
      const created = await createRequest(customer);
      const approve = await authed(
        "post",
        approvePath(created.id),
        admin.cookie,
      ).send({ operatorId: operator.id });
      expect(approve.status).toBe(200);
      if (status === "SCHEDULED") {
        await setRequestFields(created.id, { status: "SCHEDULED" });
      }
      await db.collection("notifications").deleteMany({});

      const reason = `Admin cancelled ${status.toLowerCase()}`;
      const res = await authed(
        "post",
        cancelPath(created.id),
        admin.cookie,
      ).send({ reason });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("CANCELLED");
      expect(res.body.data.operator.id).toBe(operator.id);
      expect(res.body.data.cancellation).toMatchObject({
        byRole: "admin",
        reason,
      });

      const raw = await dbRequest(created.id);
      expect(raw?.status).toBe("CANCELLED");
      expect(raw?.cancellation?.byRole).toBe("admin");

      const customerRows = await notificationsFor(customer.userId);
      expect(customerRows).toHaveLength(1);
      expect(customerRows[0]).toMatchObject({
        type: "REQUEST_CANCELLED",
        link: `/dashboard/requests/${created.id}`,
        dedupeKey: `REQUEST_CANCELLED:${created.id}:${customer.userId}`,
      });
      const operatorRows = await notificationsFor(operator.id);
      expect(operatorRows).toHaveLength(1);
      expect(operatorRows[0]).toMatchObject({
        type: "REQUEST_CANCELLED",
        title: "A pickup was cancelled",
        link: `/operator/requests/${created.id}`,
        dedupeKey: `REQUEST_CANCELLED:${created.id}:${operator.id}`,
      });
      expect(String(operatorRows[0]!.body)).toContain(reason);
      expect(await notificationsFor(admin.userId)).toHaveLength(0);
      expect(await allNotifications()).toHaveLength(2);
    }
  });

  it("validates the reason/body strictly and returns 409 for non-cancellable states", async () => {
    const admin = await createUser("admin", {}, { name: "Cancel Validate" });
    const customer = await createUser("customer", {}, { name: "Cancel Validate Customer" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    for (const body of [
      {},
      { reason: "" },
      { reason: "   " },
      { reason: "x".repeat(501) },
      { reason: null },
      { reason: "Valid reason", status: "COMPLETED" },
      { reason: "Valid reason", cancellation: { byRole: "admin" } },
    ]) {
      const res = await authed(
        "post",
        cancelPath(created.id),
        admin.cookie,
      ).send(body);
      expect(res.status).toBe(422);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      if (body.reason === undefined || body.reason === "") {
        expect(fieldErrors(res).some((field) => field.path === "reason")).toBe(true);
      }
    }
    expect((await dbRequest(created.id))?.status).toBe("REQUESTED");

    for (const id of ["nope", new ObjectId().toString()]) {
      const res = await authed(
        "post",
        cancelPath(id),
        admin.cookie,
      ).send({ reason: "Missing" });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("REQUEST_NOT_FOUND");
    }

    const second = await createRequest(customer);
    for (const status of [
      "REJECTED",
      "COLLECTED",
      "AWAITING_PAYMENT",
      "PAID",
      "COMPLETED",
      "CANCELLED",
    ]) {
      await setRequestFields(second.id, { status });
      const res = await authed(
        "post",
        cancelPath(second.id),
        admin.cookie,
      ).send({ reason: "Too late" });
      expect(res.status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("REQUEST_NOT_CANCELLABLE");
    }

    // 500-character boundary is accepted.
    const boundary = await createRequest(customer);
    const ok = await authed(
      "post",
      cancelPath(boundary.id),
      admin.cookie,
    ).send({ reason: "c".repeat(500) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.cancellation.reason).toBe("c".repeat(500));
  });

  it("lets only one concurrent cancellation win", async () => {
    const admin = await createUser("admin", {}, { name: "Cancel Race Admin" });
    const customer = await createUser("customer", {}, { name: "Cancel Race Customer" });
    const created = await createRequest(customer);
    await db.collection("notifications").deleteMany({});

    const [a, b] = await Promise.all([
      authed("post", cancelPath(created.id), admin.cookie).send({
        reason: "First cancel",
      }),
      authed("post", cancelPath(created.id), admin.cookie).send({
        reason: "Second cancel",
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 200 ? b : a;
    expect(loser.body.error.code).toBe("REQUEST_NOT_CANCELLABLE");
    expect(await notificationsFor(customer.userId)).toHaveLength(1);
  });
});
