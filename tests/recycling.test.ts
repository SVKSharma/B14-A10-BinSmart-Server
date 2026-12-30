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
const TEST_PASSWORD = "S23_SECRET_PASSWORD_7K3M";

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
}

interface FixtureArea {
  id: string;
  name: string;
  city: string;
}

interface FixtureCenter {
  id: string;
  name: string;
  address: string;
  active: boolean;
}

let categories: Record<string, FixtureCategory>;
let areas: Record<string, FixtureArea>;
let centers: Record<string, FixtureCenter>;

function sessionCookie(res: request.Response): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return (list.find((c) => c.startsWith("binsmart.session_token=")) ?? "").split(";")[0] ?? "";
}

async function createUser(role: Role = "customer"): Promise<TestUser> {
  emailCounter += 1;
  const name = `S23 ${role} ${emailCounter}`;
  const email = `s23${role}${emailCounter}@example.com`.toLowerCase();
  const res = await request(app)
    .post("/api/auth/sign-up/email")
    .set("Origin", ORIGIN)
    .send({ name, email, password: TEST_PASSWORD, phone: "01712345678" });
  expect(res.status).toBe(200);
  const cookie = sessionCookie(res);
  const auth = await bearerFromSessionCookie(app, cookie);
  const userId = String(res.body.user.id);
  if (role !== "customer") {
    await db.collection("user").updateOne({ _id: new ObjectId(userId) }, { $set: { role } });
  }
  return { cookie: auth, userId, email, name, role };
}

function authed(method: "get" | "post" | "put", path: string, cookie?: string) {
  const req = request(app)[method](path);
  if (cookie) req.set("Authorization", cookie);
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
      },
    ]),
  );
  const areaRows = await db.collection("serviceareas").find({}).toArray();
  // Keep Dhaka neighbourhood fixtures when an upazila shares a name.
  areas = {};
  for (const row of areaRows) {
    const key = String(row.name);
    const isDhaka = String(row.city) === "Dhaka";
    if (key in areas && (areas[key]!.city === "Dhaka" || !isDhaka)) continue;
    areas[key] = {
      id: row._id.toString(),
      name: key,
      city: String(row.city),
    };
  }
  const centerRows = await db.collection("recyclingcenters").find({}).toArray();
  centers = Object.fromEntries(
    centerRows.map((row) => [
      String(row.name),
      {
        id: row._id.toString(),
        name: String(row.name),
        address: String(row.address),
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

function twoItemOverrides() {
  return {
    items: [
      { categoryId: categories.plastic!.id, estimatedGrams: 1500, description: "Clean bottles" },
      { categoryId: categories.paper!.id, estimatedGrams: 2000, description: "Cardboard boxes" },
    ],
  };
}

async function createPaidRequest(
  admin: TestUser,
  customer: TestUser,
  operator: TestUser,
  overrides: Record<string, unknown> = {},
) {
  const created = await authed("post", "/api/customer/requests", customer.cookie).send({
    items: [{ categoryId: categories.plastic!.id, estimatedGrams: 1500, description: "Clean bottles" }],
    serviceAreaId: areas.Dhanmondi!.id,
    addressLine: "House 12, Road 5, Dhanmondi",
    preferredDate: pickupDate(1),
    preferredTimeSlot: "MORNING",
    ...overrides,
  });
  expect(created.status).toBe(201);
  const requestId = created.body.data.id as string;

  const approved = await authed(
    "post",
    `/api/admin/requests/${requestId}/approve`,
    admin.cookie,
  ).send({ operatorId: operator.userId });
  expect(approved.status).toBe(200);

  const schedule = await authed(
    "post",
    `/api/operator/requests/${requestId}/schedule`,
    operator.cookie,
  ).send({ pickupDate: pickupDate(2), timeSlot: "AFTERNOON" });
  expect(schedule.status).toBe(200);
  const items = schedule.body.data.items as Array<{
    id: string;
    unitPricePoishaPerKg: number;
    category: { slug: string };
  }>;

  const collection = await authed(
    "post",
    `/api/operator/requests/${requestId}/collection`,
    operator.cookie,
  ).send({
    items: items.map((item) => ({
      itemId: item.id,
      actualGrams: item.category.slug === "plastic" ? 20000 : 30000,
    })),
    collectedDate: dhakaDateString(),
  });
  expect(collection.status).toBe(200);

  const fee = await authed(
    "post",
    `/api/operator/requests/${requestId}/confirm-fee`,
    operator.cookie,
  ).send({});
  expect(fee.status).toBe(200);

  await db.collection("collectionrequests").updateOne(
    { _id: new ObjectId(requestId) },
    { $set: { status: "PAID", paymentStatus: "PAID", paidAt: new Date() } },
  );

  const detail = await authed("get", `/api/operator/requests/${requestId}`, operator.cookie);
  expect(detail.status).toBe(200);
  return {
    id: requestId,
    requestNumber: created.body.data.requestNumber as string,
    items: detail.body.data.items as Array<{
      id: string;
      category: { name: string; slug: string };
      actualGrams: number;
      processingStatus: string;
    }>,
  };
}

async function dbRequest(id: string) {
  return db.collection("collectionrequests").findOne({ _id: new ObjectId(id) });
}

async function notificationsFor(userId: string, type?: string) {
  return db
    .collection("notifications")
    .find({ user: new ObjectId(userId), ...(type ? { type } : {}) })
    .sort({ createdAt: 1 })
    .toArray();
}

function fieldErrors(res: request.Response) {
  return (res.body?.error?.fields ?? []) as Array<{ path: string; message: string }>;
}

function expectValidationError(res: request.Response, path: string, part?: string) {
  expect(res.status).toBe(422);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.body.error.code).toBe("VALIDATION_ERROR");
  expect(
    fieldErrors(res).some(
      (field) => field.path === path && (part === undefined || field.message.includes(part)),
    ),
    JSON.stringify(fieldErrors(res)),
  ).toBeTruthy();
}

function recyclingPath(requestId: string, itemId: string) {
  return `/api/operator/requests/${requestId}/items/${itemId}/recycling`;
}

function completePath(requestId: string) {
  return `/api/operator/requests/${requestId}/complete`;
}

function validRecyclingBody(overrides: Record<string, unknown> = {}) {
  return {
    recyclableGrams: 15000,
    nonRecyclableGrams: 5000,
    processingNotes: "Sorted bottles; caps removed before baling.",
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

describe("operator recycling access control and list", () => {
  it("requires an operator session for every route and disables caching", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const requestId = new ObjectId().toString();
    const itemId = new ObjectId().toString();

    const routes: Array<["get" | "post" | "put", string, Record<string, unknown>?]> = [
      ["get", "/api/operator/recycling"],
      ["get", "/api/operator/recycling-centers"],
      ["get", `/api/operator/requests/${requestId}/recycling`],
      ["put", recyclingPath(requestId, itemId), validRecyclingBody()],
      ["post", completePath(requestId), {}],
    ];

    for (const [method, path, body] of routes) {
      const unauth = authed(method, path);
      if (body) unauth.send(body);
      const unauthRes = await unauth;
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers["cache-control"]).toBe("no-store");

      for (const other of [customer, admin]) {
        const res = authed(method, path, other.cookie);
        if (body) res.send(body);
        const response = await res;
        expect(response.status).toBe(403);
        expect(response.headers["cache-control"]).toBe("no-store");
      }
    }

    const list = await authed("get", "/api/operator/recycling", operator.cookie);
    expect(list.status).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body).toEqual({
      data: [],
      meta: { page: 1, limit: 10, total: 0, pages: 1 },
    });

    const invalidQuery = await authed(
      "get",
      "/api/operator/recycling?status=PENDING",
      operator.cookie,
    );
    expect(invalidQuery.status).toBe(422);
    expect(invalidQuery.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("lists only own paid/completed requests with per-item progress and filters", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const otherOperator = await createUser("operator");

    const paid = await createPaidRequest(admin, customer, operator, twoItemOverrides());
    const awaiting = await authed("post", "/api/customer/requests", customer.cookie).send({
      items: [{ categoryId: categories.plastic!.id, estimatedGrams: 1000 }],
      serviceAreaId: areas.Dhanmondi!.id,
      addressLine: "Awaiting address",
      preferredDate: pickupDate(1),
      preferredTimeSlot: "MORNING",
    });
    const awaitingRes = await authed(
      "post",
      `/api/admin/requests/${awaiting.body.data.id}/approve`,
      admin.cookie,
    ).send({ operatorId: operator.userId });
    expect(awaitingRes.status).toBe(200);

    const otherPaid = await createPaidRequest(admin, customer, otherOperator);

    const list = await authed("get", "/api/operator/recycling", operator.cookie);
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({
      id: paid.id,
      requestNumber: paid.requestNumber,
      status: "PAID",
      paymentStatus: "PAID",
      itemCount: 2,
      processedItemCount: 0,
      pendingItemCount: 2,
      totalActualGrams: 50000,
      totalRecyclableGrams: 0,
      totalNonRecyclableGrams: 0,
    });
    expect(list.body.data[0].items).toHaveLength(2);
    expect(list.body.data.some((row: { id: string }) => row.id === otherPaid.id)).toBe(false);

    const saved = await authed(
      "put",
      recyclingPath(paid.id, paid.items[0]!.id),
      operator.cookie,
    ).send(validRecyclingBody());
    expect(saved.status).toBe(200);

    const progress = await authed("get", "/api/operator/recycling", operator.cookie);
    expect(progress.body.data[0]).toMatchObject({
      processedItemCount: 1,
      pendingItemCount: 1,
      totalRecyclableGrams: 15000,
      totalNonRecyclableGrams: 5000,
    });

    const search = await authed(
      "get",
      `/api/operator/recycling?q=${encodeURIComponent(paid.requestNumber)}`,
      operator.cookie,
    );
    expect(search.body.meta.total).toBe(1);

    const noMatch = await authed(
      "get",
      "/api/operator/recycling?q=no-such-request",
      operator.cookie,
    );
    expect(noMatch.body.data).toEqual([]);
    expect(noMatch.body.meta.total).toBe(0);

    const premature = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(premature.status).toBe(409);
    expect(premature.body.error.code).toBe("RECYCLING_INCOMPLETE");
    const secondSaved = await authed(
      "put",
      recyclingPath(paid.id, paid.items[1]!.id),
      operator.cookie,
    ).send({
      recyclableGrams: 25000,
      nonRecyclableGrams: 5000,
      processingNotes: "Cardboard baled.",
    });
    expect(secondSaved.status).toBe(200);
    const completed = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe("COMPLETED");

    const completedOnly = await authed(
      "get",
      "/api/operator/recycling?status=COMPLETED",
      operator.cookie,
    );
    expect(completedOnly.body.meta.total).toBe(1);
    const paidOnly = await authed(
      "get",
      "/api/operator/recycling?status=PAID",
      operator.cookie,
    );
    expect(paidOnly.body.meta.total).toBe(0);
  });

  it("returns active recycling centres only", async () => {
    const operator = await createUser("operator");
    const activeName = "Mirpur Green Recovery Hub";
    const inactiveName = "Old Dhaka Sorting Shed";
    const deletedName = "Deleted Centre";
    await db.collection("recyclingcenters").updateOne(
      { name: inactiveName },
      { $set: { active: false } },
    );
    await db.collection("recyclingcenters").insertOne({
      _id: new ObjectId(),
      name: deletedName,
      address: "Nowhere",
      description: "Soft deleted centre",
      active: true,
      deletedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await authed("get", "/api/operator/recycling-centers", operator.cookie);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const names = (res.body.data as Array<{ name: string }>).map((c) => c.name);
    expect(names).toContain(activeName);
    expect(names).not.toContain(inactiveName);
    expect(names).not.toContain(deletedName);
    expect(res.body.data[0]).toEqual(
      expect.objectContaining({ id: expect.any(String), name: expect.any(String), address: expect.any(String) }),
    );
  });
});

describe("operator recycling detail and item recording", () => {
  it("returns detail only for own paid/completed requests", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const otherOperator = await createUser("operator");

    const paid = await createPaidRequest(admin, customer, operator, twoItemOverrides());
    const own = await authed(
      "get",
      `/api/operator/requests/${paid.id}/recycling`,
      operator.cookie,
    );
    expect(own.status).toBe(200);
    expect(own.body.data.id).toBe(paid.id);
    expect(own.body.data.items).toHaveLength(2);

    const foreign = await authed(
      "get",
      `/api/operator/requests/${paid.id}/recycling`,
      otherOperator.cookie,
    );
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe("REQUEST_NOT_FOUND");

    const malformed = await authed(
      "get",
      "/api/operator/requests/not-an-id/recycling",
      operator.cookie,
    );
    expect(malformed.status).toBe(404);

    await db.collection("collectionrequests").updateOne(
      { _id: new ObjectId(paid.id) },
      { $set: { status: "AWAITING_PAYMENT", paymentStatus: "PENDING", paidAt: null } },
    );
    const unpaid = await authed(
      "get",
      `/api/operator/requests/${paid.id}/recycling`,
      operator.cookie,
    );
    expect(unpaid.status).toBe(409);
    expect(unpaid.body.error.code).toBe("REQUEST_NOT_RECYCLABLE");
  });

  it("validates the recycling payload strictly on the server", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");

    const paid = await createPaidRequest(admin, customer, operator);
    const itemId = paid.items[0]!.id;
    const path = recyclingPath(paid.id, itemId);

    const extraField = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ actualGrams: 9999 }),
    );
    expectValidationError(extraField, "", "Unrecognized key");

    const mismatch = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ recyclableGrams: 14000, nonRecyclableGrams: 5000 }),
    );
    expectValidationError(mismatch, "recyclableGrams", "add up to the actual collected weight");

    const negative = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ recyclableGrams: -1, nonRecyclableGrams: 20001 }),
    );
    expectValidationError(negative, "recyclableGrams");

    const fractional = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ recyclableGrams: 15000.5, nonRecyclableGrams: 4999.5 }),
    );
    expectValidationError(fractional, "recyclableGrams");

    const emptyNotes = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ processingNotes: "   " }),
    );
    expectValidationError(emptyNotes, "processingNotes", "required");

    const longNotes = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ processingNotes: "x".repeat(1001) }),
    );
    expectValidationError(longNotes, "processingNotes");

    const malformedCenter = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ recyclingCenterId: "nope" }),
    );
    expectValidationError(malformedCenter, "recyclingCenterId");

    const unknownCenter = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ recyclingCenterId: new ObjectId().toString() }),
    );
    expectValidationError(unknownCenter, "recyclingCenterId", "active recycling centre");

    const inactiveName = "Old Dhaka Sorting Shed";
    await db.collection("recyclingcenters").updateOne(
      { name: inactiveName },
      { $set: { active: false } },
    );
    const inactiveCenter = await authed("put", path, operator.cookie).send(
      validRecyclingBody({ recyclingCenterId: centers[inactiveName]!.id }),
    );
    expectValidationError(inactiveCenter, "recyclingCenterId", "active recycling centre");

    const unknownItem = await authed(
      "put",
      recyclingPath(paid.id, new ObjectId().toString()),
      operator.cookie,
    ).send(validRecyclingBody());
    expect(unknownItem.status).toBe(404);
    expect(unknownItem.body.error.code).toBe("ITEM_NOT_FOUND");

    const otherOperator = await createUser("operator");
    const foreign = await authed("put", path, otherOperator.cookie).send(
      validRecyclingBody(),
    );
    expect(foreign.status).toBe(404);

    const unchanged = await dbRequest(paid.id);
    const storedItem = (unchanged?.items as Array<Record<string, unknown>>)[0]!;
    expect(storedItem.processingStatus).toBe("PENDING");
    expect(storedItem.recyclableGrams).toBeNull();
  });

  it("records recycling, allows corrections before completion and notifies once fully processed", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");

    const paid = await createPaidRequest(admin, customer, operator, twoItemOverrides());
    const [first, second] = paid.items;
    const center = centers["Mirpur Green Recovery Hub"]!;

    const saved = await authed(
      "put",
      recyclingPath(paid.id, first!.id),
      operator.cookie,
    ).send(
      validRecyclingBody({
        recyclableGrams: 18000,
        nonRecyclableGrams: 2000,
        recyclingCenterId: center.id,
        processingNotes: "  Bottles sorted and baled.  ",
      }),
    );
    expect(saved.status).toBe(200);
    expect(saved.headers["cache-control"]).toBe("no-store");
    const savedItem = saved.body.data.items.find(
      (item: { id: string }) => item.id === first!.id,
    );
    expect(savedItem).toMatchObject({
      actualGrams: 20000,
      recyclableGrams: 18000,
      nonRecyclableGrams: 2000,
      processingStatus: "PROCESSED",
      processingNotes: "Bottles sorted and baled.",
      recyclingCenter: { name: center.name, address: center.address },
    });
    expect(savedItem.processedAt).toEqual(expect.any(String));
    const savedTimeline = saved.body.data.timeline as Array<{
      type: string;
      byRole: string | null;
      message: string | null;
    }>;
    expect(savedTimeline.some((entry) => entry.type === "RECYCLING_COMPLETED")).toBe(true);

    const storedAfterFirst = await dbRequest(paid.id);
    expect(storedAfterFirst?.status).toBe("PAID");
    expect(await notificationsFor(customer.userId, "RECYCLING_COMPLETED")).toHaveLength(0);

    const firstProcessedAt = savedItem.processedAt as string;

    const corrected = await authed(
      "put",
      recyclingPath(paid.id, first!.id),
      operator.cookie,
    ).send({
      recyclableGrams: 17000,
      nonRecyclableGrams: 3000,
      recyclingCenterId: null,
      processingNotes: "Corrected after re-weighing.",
    });
    expect(corrected.status).toBe(200);
    const correctedItem = corrected.body.data.items.find(
      (item: { id: string }) => item.id === first!.id,
    );
    expect(correctedItem).toMatchObject({
      recyclableGrams: 17000,
      nonRecyclableGrams: 3000,
      recyclingCenter: null,
      processingNotes: "Corrected after re-weighing.",
      processingStatus: "PROCESSED",
    });
    const correctedTimeline = corrected.body.data.timeline as Array<{
      type: string;
      message: string | null;
    }>;
    const recyclingEntries = correctedTimeline.filter(
      (entry) => entry.type === "RECYCLING_COMPLETED",
    );
    expect(recyclingEntries).toHaveLength(2);
    expect(recyclingEntries[0]!.message).toContain("recorded for");
    expect(recyclingEntries[1]!.message).toContain("corrected for");
    const storedAfterCorrection = await dbRequest(paid.id);
    const storedFirst = (storedAfterCorrection?.items as Array<Record<string, unknown>>).find(
      (item) => String(item._id) === first!.id,
    )!;
    expect(new Date(storedFirst.processedAt as string).toISOString()).toBe(
      new Date(firstProcessedAt).toISOString(),
    );

    const secondSaved = await authed(
      "put",
      recyclingPath(paid.id, second!.id),
      operator.cookie,
    ).send({
      recyclableGrams: 30000,
      nonRecyclableGrams: 0,
      recyclingCenterId: center.id,
      processingNotes: "All cardboard baled.",
    });
    expect(secondSaved.status).toBe(200);

    const recyclingNotifications = await notificationsFor(customer.userId, "RECYCLING_COMPLETED");
    expect(recyclingNotifications).toHaveLength(1);
    expect(recyclingNotifications[0]!.link).toBe(`/dashboard/requests/${paid.id}`);

    const customerDetail = await authed(
      "get",
      `/api/customer/requests/${paid.id}`,
      customer.cookie,
    );
    expect(customerDetail.status).toBe(200);
    const customerItems = customerDetail.body.data.items as Array<Record<string, unknown>>;
    expect(customerItems.find((item) => item.id === first!.id)).toMatchObject({
      processingStatus: "PROCESSED",
      recyclableGrams: 17000,
      nonRecyclableGrams: 3000,
      recyclingCenter: null,
      processingNotes: "Corrected after re-weighing.",
    });
    expect(customerItems.find((item) => item.id === second!.id)).toMatchObject({
      processingStatus: "PROCESSED",
      recyclingCenter: { name: center.name, address: center.address },
    });

    const adminDetail = await authed(
      "get",
      `/api/admin/requests/${paid.id}`,
      admin.cookie,
    );
    expect(adminDetail.status).toBe(200);
    expect(
      (adminDetail.body.data.items as Array<Record<string, unknown>>).every(
        (item) => item.processingStatus === "PROCESSED",
      ),
    ).toBe(true);
  });
});

describe("operator request completion", () => {
  it("requires every item processed and notifies the customer once", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const otherOperator = await createUser("operator");

    const paid = await createPaidRequest(admin, customer, operator, twoItemOverrides());
    const [first, second] = paid.items;

    const tooEarly = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.error.code).toBe("RECYCLING_INCOMPLETE");
    expect((await dbRequest(paid.id))?.status).toBe("PAID");

    await authed("put", recyclingPath(paid.id, first!.id), operator.cookie).send(
      validRecyclingBody(),
    );
    const stillEarly = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(stillEarly.status).toBe(409);
    expect(stillEarly.body.error.code).toBe("RECYCLING_INCOMPLETE");

    await authed("put", recyclingPath(paid.id, second!.id), operator.cookie).send({
      recyclableGrams: 24000,
      nonRecyclableGrams: 6000,
      processingNotes: "Cardboard baled.",
    });

    const extraField = await authed("post", completePath(paid.id), operator.cookie).send({
      status: "COMPLETED",
    });
    expect(extraField.status).toBe(422);

    const foreign = await authed(
      "post",
      completePath(paid.id),
      otherOperator.cookie,
    ).send({});
    expect(foreign.status).toBe(404);

    const completed = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(completed.status).toBe(200);
    expect(completed.headers["cache-control"]).toBe("no-store");
    expect(completed.body.data.status).toBe("COMPLETED");
    expect(completed.body.data.paymentStatus).toBe("PAID");
    expect(completed.body.data.completedAt).toEqual(expect.any(String));
    expect(
      (completed.body.data.timeline as Array<{ type: string }>).some(
        (entry) => entry.type === "COMPLETED",
      ),
    ).toBe(true);

    const stored = await dbRequest(paid.id);
    expect(stored?.status).toBe("COMPLETED");
    expect(stored?.paymentStatus).toBe("PAID");
    expect(stored?.completedAt).toBeInstanceOf(Date);

    const completionNotifications = await notificationsFor(customer.userId, "REQUEST_COMPLETED");
    expect(completionNotifications).toHaveLength(1);
    expect(completionNotifications[0]!.link).toBe(`/dashboard/requests/${paid.id}`);

    const again = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("REQUEST_ALREADY_COMPLETED");

    const locked = await authed(
      "put",
      recyclingPath(paid.id, first!.id),
      operator.cookie,
    ).send(validRecyclingBody({ recyclableGrams: 10000, nonRecyclableGrams: 10000 }));
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe("RECYCLING_LOCKED");

    const readDetail = await authed(
      "get",
      `/api/operator/requests/${paid.id}/recycling`,
      operator.cookie,
    );
    expect(readDetail.status).toBe(200);
    expect(readDetail.body.data.status).toBe("COMPLETED");
    expect(readDetail.body.data.completedAt).toBe(completed.body.data.completedAt);

    const customerDetail = await authed(
      "get",
      `/api/customer/requests/${paid.id}`,
      customer.cookie,
    );
    expect(customerDetail.body.data.status).toBe("COMPLETED");
    expect(customerDetail.body.data.completedAt).toBe(completed.body.data.completedAt);
  });

  it("blocks completion on unpaid requests", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");

    const paid = await createPaidRequest(admin, customer, operator);
    await db.collection("collectionrequests").updateOne(
      { _id: new ObjectId(paid.id) },
      { $set: { status: "AWAITING_PAYMENT", paymentStatus: "PENDING", paidAt: null } },
    );

    const res = await authed("post", completePath(paid.id), operator.cookie).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("REQUEST_NOT_RECYCLABLE");
    expect((await dbRequest(paid.id))?.status).toBe("AWAITING_PAYMENT");
  });
});
