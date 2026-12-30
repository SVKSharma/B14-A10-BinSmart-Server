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
import { dhakaDateString, dhakaYear } from "../src/lib/dhaka-date.js";
import { CollectionRequestModel } from "../src/models/collection-request.js";
import { NotificationModel } from "../src/models/notification.js";
import { seedCatalog } from "../src/services/catalog-seed.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 20_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S14_SECRET_PASSWORD_4K8M2P";

let db: Db;
let emailCounter = 0;
let uploadCounter = 0;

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

const DETAIL_KEYS = [
  "cancellation",
  "collection",
  "completedAt",
  "createdAt",
  "customerSnapshot",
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

const SUMMARY_KEYS = [
  "createdAt",
  "estimatedFeePoisha",
  "finalFeePoisha",
  "id",
  "itemCount",
  "paymentStatus",
  "preferredDate",
  "preferredTimeSlot",
  "requestNumber",
  "status",
  "totalEstimatedGrams",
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
  options: { incomplete?: boolean; disabled?: boolean; name?: string; image?: string | null } = {},
): Promise<TestUser> {
  emailCounter += 1;
  const name = options.name ?? `Request ${role} ${emailCounter}`;
  const email = String(
    overrides.email ?? `s14${role}${emailCounter}@example.com`,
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
  const set: Record<string, unknown> = {};
  const unset: Record<string, ""> = {};
  if (role !== "customer") set.role = role;
  if (options.disabled) set.disabledAt = new Date();
  if (options.image !== undefined) set.image = options.image;
  if (options.incomplete) unset.phone = "";
  if (Object.keys(set).length > 0) {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(userId) }, { $set: set });
  }
  if (Object.keys(unset).length > 0) {
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(userId) }, { $unset: unset });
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

function itemFor(slug: string, overrides: Record<string, unknown> = {}) {
  return {
    categoryId: categories[slug]!.id,
    estimatedGrams: 1500,
    ...overrides,
  };
}

function baseCreateBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    items: [itemFor("plastic", { estimatedGrams: 1500 })],
    serviceAreaId: areas.Dhanmondi!.id,
    addressLine: "House 12, Road 5, Dhanmondi",
    preferredDate: pickupDate(1),
    preferredTimeSlot: "MORNING",
    ...overrides,
  };
}

function omit(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

async function postRequest(
  cookie: string,
  body: unknown,
): Promise<request.Response> {
  return authed("post", "/api/customer/requests", cookie).send(
    body as object,
  );
}

async function createRequest(
  customer: TestUser,
  overrides: Record<string, unknown> = {},
) {
  const res = await postRequest(customer.cookie, baseCreateBody(overrides));
  expect(res.status).toBe(201);
  expect(res.headers["cache-control"]).toBe("no-store");
  return res.body.data as Record<string, unknown> & {
    id: string;
    requestNumber: string;
    items: Array<Record<string, unknown> & { id: string }>;
    timeline: Array<Record<string, unknown>>;
  };
}

async function insertUpload(options: {
  ownerId: string;
  purpose?: string;
  attachedTo?: { kind: string; id: ObjectId; at: Date } | null;
  orphanedAt?: Date | null;
}) {
  uploadCounter += 1;
  const id = new ObjectId();
  const now = new Date();
  const doc = {
    _id: id,
    owner: new ObjectId(options.ownerId),
    purpose: options.purpose ?? "waste",
    url: `https://i.ibb.co/s14test/waste-${uploadCounter}.png`,
    publicId: `img_s14_${uploadCounter}`,
    deleteUrl: `https://ibb.co/s14delete/${uploadCounter}`,
    bytes: 2048 + uploadCounter,
    format: "png",
    width: 640,
    height: 480,
    attachedTo: options.attachedTo ?? null,
    orphanedAt: options.orphanedAt ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await db.collection("uploads").insertOne(doc);
  return { ...doc, id: id.toString() };
}

async function dbRequest(id: string) {
  return db
    .collection("collectionrequests")
    .findOne({ _id: new ObjectId(id) });
}

async function setRequestFields(id: string, set: Record<string, unknown>) {
  await db
    .collection("collectionrequests")
    .updateOne({ _id: new ObjectId(id) }, { $set: set });
}

async function notificationsFor(userId: string) {
  return db
    .collection("notifications")
    .find({ user: new ObjectId(userId) })
    .sort({ createdAt: 1 })
    .toArray();
}

function expectKeys(value: object, expected: string[]) {
  expect(Object.keys(value).sort()).toEqual(expected);
}

interface FieldError {
  path: string;
  message: string;
}

function fieldErrors(res: request.Response): FieldError[] {
  return (res.body?.error?.fields ?? []) as FieldError[];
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
  uploadCounter = 0;
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("customer request access control", () => {
  it("requires customer auth and a complete profile on every route and disables caching", async () => {
    const operator = await createUser("operator");
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const incomplete = await createUser("customer", {}, { incomplete: true });
    const randomId = new ObjectId().toString();
    const routes: Array<{
      method: "get" | "post";
      path: string;
      body?: Record<string, unknown>;
    }> = [
      { method: "get", path: "/api/customer/requests" },
      { method: "post", path: "/api/customer/requests", body: baseCreateBody() },
      { method: "get", path: `/api/customer/requests/${randomId}` },
      {
        method: "post",
        path: `/api/customer/requests/${randomId}/cancel`,
        body: { reason: "Changed plans" },
      },
    ];

    for (const route of routes) {
      const guest = await authed(route.method, route.path).send(route.body ?? {});
      expect(guest.status).toBe(401);
      expect(guest.headers["cache-control"]).toBe("no-store");
      expect(guest.body.error.code).toBe("UNAUTHENTICATED");

      for (const staff of [operator, admin]) {
        const res = await authed(
          route.method,
          route.path,
          staff.cookie,
        ).send(route.body ?? {});
        expect(res.status).toBe(403);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.body.error.code).toBe("FORBIDDEN");
      }

      const incompleteRes = await authed(
        route.method,
        route.path,
        incomplete.cookie,
      ).send(route.body ?? {});
      expect(incompleteRes.status).toBe(403);
      expect(incompleteRes.headers["cache-control"]).toBe("no-store");
      expect(incompleteRes.body.error.code).toBe("PROFILE_INCOMPLETE");
    }

    expect(
      (await authed("get", "/api/customer/requests", customer.cookie)).status,
    ).toBe(200);
    expect(
      (
        await authed(
          "get",
          `/api/customer/requests/${randomId}`,
          customer.cookie,
        )
      ).status,
    ).toBe(404);
    expect(
      await db.collection("collectionrequests").countDocuments({}),
    ).toBe(0);
    expect(await db.collection("counters").countDocuments({})).toBe(0);
  });
});

describe("request creation, snapshots and pricing", () => {
  it("creates a request with server prices, snapshots, timeline and upload attachment", async () => {
    const customer = await createUser("customer", {}, { name: "Rina Akter" });
    const adminOne = await createUser("admin", {}, { name: "Admin One" });
    const adminTwo = await createUser("admin", {}, { name: "Admin Two" });
    const disabledAdmin = await createUser(
      "admin",
      {},
      { name: "Disabled Admin", disabled: true },
    );
    const operator = await createUser("operator");
    const upload = await insertUpload({ ownerId: customer.userId });

    const res = await postRequest(customer.cookie, {
      items: [
        {
          categoryId: categories.plastic!.id,
          estimatedGrams: 1500,
          description: "  Clean PET bottles  ",
          wasteImageUploadId: upload.id,
        },
        { categoryId: categories.paper!.id, estimatedGrams: 2500 },
      ],
      serviceAreaId: areas.Dhanmondi!.id,
      addressLine: "  House 12, Road 5, Dhanmondi  ",
      preferredDate: pickupDate(2),
      preferredTimeSlot: "AFTERNOON",
      instructions: "  Call before arrival  ",
    });

    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    const year = dhakaYear();
    expect(data.id).toMatch(/^[0-9a-f]{24}$/);
    expect(data.requestNumber).toBe(`BS-${year}-000001`);
    expect(data.status).toBe("REQUESTED");
    expect(data.paymentStatus).toBe("UNPAID");
    expect(data.customerSnapshot).toEqual({
      name: "Rina Akter",
      email: customer.email,
      phone: "01712345678",
    });
    expect(data.serviceArea).toEqual({ name: "Dhanmondi", city: "Dhaka" });
    expect(data.pickup).toEqual({
      addressLine: "House 12, Road 5, Dhanmondi",
      preferredDate: pickupDate(2),
      preferredTimeSlot: "AFTERNOON",
      instructions: "Call before arrival",
    });
    expect(data.items).toHaveLength(2);
    expect(data.items[0].id).toMatch(/^[0-9a-f]{24}$/);
    expectKeys(data.items[0], ITEM_KEYS);
    expect(data.items[0]).toMatchObject({
      category: {
        id: categories.plastic!.id,
        name: "Plastic",
        slug: "plastic",
        image: categories.plastic!.image,
      },
      unitPricePoishaPerKg: 2500,
      estimatedGrams: 1500,
      estimatedLineFeePoisha: 3750,
      description: "Clean PET bottles",
      wasteImage: { url: upload.url, publicId: upload.publicId },
      actualGrams: null,
      recyclableGrams: null,
      nonRecyclableGrams: null,
      processingStatus: "PENDING",
      recyclingCenter: null,
      processingNotes: null,
      processedAt: null,
    });
    expect(data.items[1]).toMatchObject({
      category: {
        id: categories.paper!.id,
        name: "Paper & Cardboard",
        slug: "paper",
      },
      unitPricePoishaPerKg: 1200,
      estimatedGrams: 2500,
      estimatedLineFeePoisha: 3000,
      description: null,
      wasteImage: null,
    });
    expect(data.estimatedFeePoisha).toBe(6750);
    expect(data.finalFeePoisha).toBeNull();
    expect(data.operator).toBeNull();
    expect(data.collection).toBeNull();
    expect(data.cancellation).toBeNull();
    expect(data.rejectedAt).toBeNull();
    expect(data.rejectionReason).toBeNull();
    expect(data.paidAt).toBeNull();
    expect(data.completedAt).toBeNull();
    expect(data.timeline).toHaveLength(1);
    expectKeys(data.timeline[0], ["at", "byRole", "message", "type"]);
    expect(data.timeline[0]).toMatchObject({
      type: "CREATED",
      byRole: "customer",
      message: "Request submitted.",
    });
    expect(Number.isNaN(Date.parse(data.timeline[0].at))).toBe(false);
    expect(Number.isNaN(Date.parse(data.createdAt))).toBe(false);

    // The response never exposes storage internals, actor ids or upload secrets.
    const serialized = JSON.stringify(res.body);
    for (const forbidden of [
      "deleteUrl",
      "attachedTo",
      "orphanedAt",
      "byUser",
      "assignedBy",
      "processedBy",
      "collectedBy",
      "__v",
      "_id",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(data.items[0].wasteImage).not.toHaveProperty("deleteUrl");

    // Raw document: identity refs, immutable snapshots, embedded item ids.
    const raw = await dbRequest(data.id);
    expect(raw).not.toBeNull();
    const rawDoc = raw!;
    expect(rawDoc.requestNumber).toBe(`BS-${year}-000001`);
    expect(rawDoc.customer).toEqual(new ObjectId(customer.userId));
    expect(rawDoc.customerSnapshot).toEqual({
      name: "Rina Akter",
      email: customer.email,
      phone: "01712345678",
    });
    expect(rawDoc.serviceArea).toEqual({
      id: new ObjectId(areas.Dhanmondi!.id),
      name: "Dhanmondi",
      city: "Dhaka",
    });
    expect(rawDoc.pickup).toEqual({
      addressLine: "House 12, Road 5, Dhanmondi",
      preferredDate: pickupDate(2),
      preferredTimeSlot: "AFTERNOON",
      instructions: "Call before arrival",
    });
    expect(rawDoc.status).toBe("REQUESTED");
    expect(rawDoc.paymentStatus).toBe("UNPAID");
    expect(rawDoc.estimatedFeePoisha).toBe(6750);
    expect(rawDoc.finalFeePoisha).toBeNull();
    expect(rawDoc.operator).toBeNull();
    expect(rawDoc.items).toHaveLength(2);
    const rawItem = rawDoc.items[0] as Record<string, unknown> & {
      _id: ObjectId;
    };
    const secondItem = rawDoc.items[1] as Record<string, unknown>;
    expect(rawItem._id).toBeInstanceOf(ObjectId);
    expect(rawItem._id.toString()).toBe(data.items[0].id);
    expect(rawItem.category).toEqual(new ObjectId(categories.plastic!.id));
    expect(rawItem.categorySnapshot).toEqual({
      name: "Plastic",
      slug: "plastic",
      image: categories.plastic!.image,
    });
    expect(rawItem.unitPricePoishaPerKg).toBe(2500);
    expect(rawItem.estimatedGrams).toBe(1500);
    expect(rawItem.description).toBe("Clean PET bottles");
    expect(rawItem.wasteImage).toEqual({
      url: upload.url,
      publicId: upload.publicId,
    });
    expect(rawItem.processingStatus).toBe("PENDING");
    expect(rawItem.actualGrams).toBeNull();
    expect(rawItem.recyclingCenter).toBeNull();
    expect(secondItem.wasteImage).toBeNull();
    expect(secondItem.description).toBeNull();
    const rawTimeline = rawDoc.timeline[0] as Record<string, unknown>;
    expect(rawTimeline).toMatchObject({
      type: "CREATED",
      byRole: "customer",
      byUser: new ObjectId(customer.userId),
      message: "Request submitted.",
    });
    expect(rawTimeline.meta).toBeNull();

    // Atomic counter document and unique request number.
    const counter = await db
      .collection("counters")
      .findOne({ _id: `request:${year}` as unknown as ObjectId });
    expect(counter?.seq).toBe(1);

    // Owned upload attached to the new item id; not orphaned.
    const storedUpload = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(upload.id) });
    expect(storedUpload?.attachedTo).toMatchObject({
      kind: "request-item",
      id: new ObjectId(data.items[0].id),
    });
    expect(storedUpload?.orphanedAt).toBeNull();

    // Active admins are notified; disabled admin, operator and customer are not.
    for (const admin of [adminOne, adminTwo]) {
      const rows = await notificationsFor(admin.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: "REQUEST_CREATED",
        title: "New pickup request",
        link: `/admin/requests/${data.id}`,
        dedupeKey: `REQUEST_CREATED:${data.id}:${admin.userId}`,
        readAt: null,
      });
      expect(String(rows[0]!.body)).toContain("Rina Akter");
      expect(String(rows[0]!.body)).toContain(data.requestNumber);
    }
    expect(await notificationsFor(disabledAdmin.userId)).toHaveLength(0);
    expect(await notificationsFor(customer.userId)).toHaveLength(0);
    expect(await notificationsFor(operator.userId)).toHaveLength(0);

    // Admin inbox exposes the notification through the real API too.
    const inbox = await authed("get", "/api/notifications", adminOne.cookie);
    expect(inbox.status).toBe(200);
    expect(inbox.body.data[0]).toMatchObject({
      type: "REQUEST_CREATED",
      link: `/admin/requests/${data.id}`,
    });
  });

  it("prices per line with half-up rounding and sums rounded lines", async () => {
    const customer = await createUser("customer");
    // organic 1g × 500 / 1000 = 0.5 → 1; glass 1g × 800 / 1000 = 0.8 → 1.
    // Rounding the unrounded aggregate (1.3) would give 1, so the total 2
    // proves line-level rounding.
    const data = await createRequest(customer, {
      items: [
        itemFor("organic", { estimatedGrams: 1 }),
        itemFor("glass", { estimatedGrams: 1 }),
      ],
    });
    expect(data.items.map((item) => item.estimatedLineFeePoisha)).toEqual([1, 1]);
    expect(data.estimatedFeePoisha).toBe(2);

    const second = await createRequest(customer, {
      items: [
        itemFor("metal", { estimatedGrams: 750 }),
        itemFor("e-waste", { estimatedGrams: 1250 }),
        itemFor("paper", { estimatedGrams: 2500 }),
      ],
    });
    // 750×9000/1000 = 6750; 1250×8000/1000 = 10000; 2500×1200/1000 = 3000.
    expect(second.items.map((item) => item.estimatedLineFeePoisha)).toEqual([
      6750, 10_000, 3000,
    ]);
    expect(second.estimatedFeePoisha).toBe(19_750);
    expect(second.requestNumber).toBe(
      `BS-${dhakaYear()}-${String(2).padStart(6, "0")}`,
    );
  });

  it("issues unique sequential request numbers under concurrent submissions", async () => {
    const customer = await createUser("customer");
    const year = dhakaYear();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => postRequest(customer.cookie, baseCreateBody())),
    );
    expect(responses.map((res) => res.status)).toEqual([201, 201, 201, 201, 201]);
    const numbers = responses
      .map((res) => res.body.data.requestNumber as string)
      .sort();
    expect(numbers).toEqual(
      [1, 2, 3, 4, 5].map(
        (sequence) => `BS-${year}-${String(sequence).padStart(6, "0")}`,
      ),
    );
    expect(
      await db.collection("collectionrequests").countDocuments({}),
    ).toBe(5);
    const counter = await db
      .collection("counters")
      .findOne({ _id: `request:${year}` as unknown as ObjectId });
    expect(counter?.seq).toBe(5);
  });

  it("continues numbering from an existing counter document", async () => {
    const customer = await createUser("customer");
    const year = dhakaYear();
    await db.collection("counters").updateOne(
      { _id: `request:${year}` as unknown as ObjectId },
      { $set: { seq: 41 } },
      { upsert: true },
    );
    const data = await createRequest(customer);
    expect(data.requestNumber).toBe(`BS-${year}-000042`);
  });

  it("keeps snapshots and fees frozen after catalog edits and protects referenced rows", async () => {
    const customer = await createUser("customer");
    const admin = await createUser("admin");
    const data = await createRequest(customer, {
      items: [
        itemFor("plastic", { estimatedGrams: 2000 }),
        itemFor("paper", { estimatedGrams: 1000 }),
      ],
    });
    expect(data.estimatedFeePoisha).toBe(6200); // 5000 + 1200

    await db.collection("wastecategories").updateOne(
      { _id: new ObjectId(categories.plastic!.id) },
      {
        $set: {
          name: "Renamed Plastic",
          slug: "renamed-plastic",
          pricePerKgPoisha: 9999,
          description: "Changed after submission.",
          image: { url: "https://i.ibb.co/s14/renamed.png", publicId: "img_new" },
        },
      },
    );
    await db.collection("serviceareas").updateOne(
      { _id: new ObjectId(areas.Dhanmondi!.id) },
      { $set: { name: "Renamed Area", city: "Chattogram" } },
    );

    const detail = await authed(
      "get",
      `/api/customer/requests/${data.id}`,
      customer.cookie,
    );
    expect(detail.status).toBe(200);
    expect(detail.headers["cache-control"]).toBe("no-store");
    expect(detail.body.data.requestNumber).toBe(data.requestNumber);
    expect(detail.body.data.serviceArea).toEqual({
      name: "Dhanmondi",
      city: "Dhaka",
    });
    expect(detail.body.data.items[0].category).toMatchObject({
      id: categories.plastic!.id,
      name: "Plastic",
      slug: "plastic",
      image: categories.plastic!.image,
    });
    expect(detail.body.data.items[0].unitPricePoishaPerKg).toBe(2500);
    expect(detail.body.data.items[0].estimatedLineFeePoisha).toBe(5000);
    expect(detail.body.data.estimatedFeePoisha).toBe(6200);

    // Section 12/13 in-use guards now see the real request and refuse deletion.
    const deleteCategory = await authed(
      "delete",
      `/api/admin/categories/${categories.plastic!.id}`,
      admin.cookie,
    );
    expect(deleteCategory.status).toBe(409);
    expect(deleteCategory.body.error.code).toBe("CATEGORY_IN_USE");
    const deleteArea = await authed(
      "delete",
      `/api/admin/areas/${areas.Dhanmondi!.id}`,
      admin.cookie,
    );
    expect(deleteArea.status).toBe(409);
    expect(deleteArea.body.error.code).toBe("AREA_IN_USE");
  });

  it("treats blank optional text and null optionals as absent and accepts today in Dhaka", async () => {
    const customer = await createUser("customer");
    const res = await postRequest(customer.cookie, {
      ...baseCreateBody({
        preferredDate: pickupDate(0),
        preferredTimeSlot: "EVENING",
        instructions: "   ",
      }),
      items: [
        itemFor("plastic", {
          estimatedGrams: 1000,
          description: "   ",
          wasteImageUploadId: null,
        }),
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.pickup).toMatchObject({
      preferredDate: pickupDate(0),
      preferredTimeSlot: "EVENING",
      instructions: null,
    });
    expect(res.body.data.items[0].description).toBeNull();
    expect(res.body.data.items[0].wasteImage).toBeNull();
  });
});

describe("request create validation and catalog rules", () => {
  it("rejects malformed payloads with field-level 422 errors before touching storage", async () => {
    const customer = await createUser("customer");
    const upload = await insertUpload({ ownerId: customer.userId });
    const base = () => baseCreateBody();

    const cases: Array<{
      label: string;
      build: () => Record<string, unknown>;
      path: string;
      message?: string;
    }> = [
      { label: "empty items", build: () => ({ ...base(), items: [] }), path: "items" },
      { label: "missing items", build: () => omit(base(), "items"), path: "items" },
      { label: "items not an array", build: () => ({ ...base(), items: "plastic" }), path: "items" },
      {
        label: "too many items",
        build: () => ({
          ...base(),
          items: Array.from({ length: 21 }, () => ({
            categoryId: new ObjectId().toString(),
            estimatedGrams: 1000,
          })),
        }),
        path: "items",
        message: "at most 20",
      },
      {
        label: "malformed category id",
        build: () => ({ ...base(), items: [itemFor("plastic", { categoryId: "not-an-id" })] }),
        path: "items.0.categoryId",
      },
      {
        label: "zero grams",
        build: () => ({ ...base(), items: [itemFor("plastic", { estimatedGrams: 0 })] }),
        path: "items.0.estimatedGrams",
      },
      {
        label: "negative grams",
        build: () => ({ ...base(), items: [itemFor("plastic", { estimatedGrams: -5 })] }),
        path: "items.0.estimatedGrams",
      },
      {
        label: "fractional grams",
        build: () => ({ ...base(), items: [itemFor("plastic", { estimatedGrams: 1.5 })] }),
        path: "items.0.estimatedGrams",
      },
      {
        label: "string grams",
        build: () => ({ ...base(), items: [itemFor("plastic", { estimatedGrams: "1500" })] }),
        path: "items.0.estimatedGrams",
      },
      {
        label: "grams over limit",
        build: () => ({ ...base(), items: [itemFor("plastic", { estimatedGrams: 10_000_001 })] }),
        path: "items.0.estimatedGrams",
      },
      {
        label: "missing estimated grams",
        build: () => {
          const item: Record<string, unknown> = { ...itemFor("plastic") };
          delete item.estimatedGrams;
          return { ...base(), items: [item] };
        },
        path: "items.0.estimatedGrams",
      },
      {
        label: "item description too long",
        build: () => ({
          ...base(),
          items: [itemFor("plastic", { description: "x".repeat(1001) })],
        }),
        path: "items.0.description",
      },
      {
        label: "malformed image upload id",
        build: () => ({
          ...base(),
          items: [itemFor("plastic", { wasteImageUploadId: "bad-image" })],
        }),
        path: "items.0.wasteImageUploadId",
      },
      {
        label: "duplicate category ids",
        build: () => ({ ...base(), items: [itemFor("plastic"), itemFor("plastic")] }),
        path: "items.1.categoryId",
        message: "only be selected once",
      },
      {
        label: "duplicate category ids with different hex case",
        build: () => ({
          ...base(),
          items: [
            itemFor("plastic"),
            itemFor("plastic", { categoryId: categories.plastic!.id.toUpperCase() }),
          ],
        }),
        path: "items.1.categoryId",
        message: "only be selected once",
      },
      {
        label: "duplicate image upload ids",
        build: () => ({
          ...base(),
          items: [
            itemFor("plastic", { wasteImageUploadId: upload.id }),
            itemFor("paper", { wasteImageUploadId: upload.id.toUpperCase() }),
          ],
        }),
        path: "items.1.wasteImageUploadId",
        message: "same image",
      },
      {
        label: "malformed service area id",
        build: () => ({ ...base(), serviceAreaId: "not-an-id" }),
        path: "serviceAreaId",
      },
      {
        label: "missing service area id",
        build: () => omit(base(), "serviceAreaId"),
        path: "serviceAreaId",
      },
      {
        label: "short address",
        build: () => ({ ...base(), addressLine: "Road" }),
        path: "addressLine",
      },
      {
        label: "blank address",
        build: () => ({ ...base(), addressLine: "     " }),
        path: "addressLine",
      },
      {
        label: "too long address",
        build: () => ({ ...base(), addressLine: "x".repeat(301) }),
        path: "addressLine",
      },
      {
        label: "bad date format",
        build: () => ({ ...base(), preferredDate: "26-12-2026" }),
        path: "preferredDate",
      },
      {
        label: "invalid calendar date",
        build: () => ({ ...base(), preferredDate: "2026-02-30" }),
        path: "preferredDate",
      },
      {
        label: "past date",
        build: () => ({ ...base(), preferredDate: pickupDate(-1) }),
        path: "preferredDate",
        message: "today or later",
      },
      {
        label: "missing date",
        build: () => omit(base(), "preferredDate"),
        path: "preferredDate",
      },
      {
        label: "invalid time slot",
        build: () => ({ ...base(), preferredTimeSlot: "MIDNIGHT" }),
        path: "preferredTimeSlot",
      },
      {
        label: "lowercase time slot",
        build: () => ({ ...base(), preferredTimeSlot: "morning" }),
        path: "preferredTimeSlot",
      },
      {
        label: "missing time slot",
        build: () => omit(base(), "preferredTimeSlot"),
        path: "preferredTimeSlot",
      },
      {
        label: "instructions too long",
        build: () => ({ ...base(), instructions: "x".repeat(1001) }),
        path: "instructions",
      },
      {
        label: "client price field rejected",
        build: () => ({ ...base(), estimatedFeePoisha: 1 }),
        path: "",
        message: "estimatedFeePoisha",
      },
      {
        label: "client status fields rejected",
        build: () => ({ ...base(), status: "APPROVED", paymentStatus: "PAID" }),
        path: "",
        message: "status",
      },
      {
        label: "client assignment fields rejected",
        build: () => ({ ...base(), operatorId: new ObjectId().toString() }),
        path: "",
        message: "operatorId",
      },
      {
        label: "item unit price rejected",
        build: () => ({
          ...base(),
          items: [itemFor("plastic", { unitPricePoishaPerKg: 1 })],
        }),
        path: "items.0",
        message: "unitPricePoishaPerKg",
      },
      {
        label: "unknown item field rejected",
        build: () => ({
          ...base(),
          items: [itemFor("plastic", { actualGrams: 1000 })],
        }),
        path: "items.0",
        message: "actualGrams",
      },
    ];

    for (const testCase of cases) {
      const res = await postRequest(customer.cookie, testCase.build());
      expectValidationError(res, testCase.path, testCase.message);
    }

    // Body-less POST is validated the same way.
    const empty = await authed("post", "/api/customer/requests", customer.cookie);
    expectValidationError(empty, "items");

    expect(await db.collection("collectionrequests").countDocuments({})).toBe(0);
    expect(await db.collection("counters").countDocuments({})).toBe(0);
    const storedUpload = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(upload.id) });
    expect(storedUpload?.attachedTo).toBeNull();
    expect(storedUpload?.orphanedAt).toBeNull();
  });

  it("rejects duplicate, unknown, inactive and soft-deleted categories or areas with 422 fields", async () => {
    const customer = await createUser("customer");
    const unknownId = new ObjectId().toString();

    const unknownCategory = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [itemFor("plastic", { categoryId: unknownId })],
    });
    expectValidationError(
      unknownCategory,
      "items.0.categoryId",
      "not available",
    );

    const inactiveCategory = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [itemFor("textile")],
    });
    expectValidationError(
      inactiveCategory,
      "items.0.categoryId",
      "not available",
    );

    await db.collection("wastecategories").updateOne(
      { _id: new ObjectId(categories.metal!.id) },
      { $set: { deletedAt: new Date() } },
    );
    const deletedCategory = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [itemFor("metal")],
    });
    expectValidationError(
      deletedCategory,
      "items.0.categoryId",
      "not available",
    );

    const duplicate = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [itemFor("plastic"), itemFor("plastic")],
    });
    expectValidationError(duplicate, "items.1.categoryId");

    const mixed = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [itemFor("plastic"), itemFor("textile")],
    });
    expectValidationError(mixed, "items.1.categoryId", "not available");
    expect(
      fieldErrors(mixed).some((field) => field.path === "items.0.categoryId"),
    ).toBe(false);

    const inactiveArea = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      serviceAreaId: areas.Ashulia!.id,
    });
    expectValidationError(inactiveArea, "serviceAreaId", "not available");

    const unknownArea = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      serviceAreaId: unknownId,
    });
    expectValidationError(unknownArea, "serviceAreaId", "not available");

    await db.collection("serviceareas").updateOne(
      { _id: new ObjectId(areas.Banani!.id) },
      { $set: { deletedAt: new Date() } },
    );
    const deletedArea = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      serviceAreaId: areas.Banani!.id,
    });
    expectValidationError(deletedArea, "serviceAreaId", "not available");

    expect(await db.collection("collectionrequests").countDocuments({})).toBe(0);
    expect(await db.collection("counters").countDocuments({})).toBe(0);
  });
});

describe("request item image uploads", () => {
  it("rejects missing, foreign, wrong-purpose, orphaned and already-attached uploads", async () => {
    const customer = await createUser("customer");
    const other = await createUser("customer");

    const cases: Array<{
      uploadId: string;
      status: number;
      code: string;
      prepare?: () => Promise<void>;
    }> = [
      {
        uploadId: new ObjectId().toString(),
        status: 404,
        code: "UPLOAD_NOT_FOUND",
      },
      {
        uploadId: "not-an-object-id",
        status: 422,
        code: "VALIDATION_ERROR",
      },
    ];

    const foreign = await insertUpload({ ownerId: other.userId });
    cases.push({
      uploadId: foreign.id,
      status: 404,
      code: "UPLOAD_NOT_FOUND",
    });
    const wrongPurpose = await insertUpload({
      ownerId: customer.userId,
      purpose: "profile",
    });
    cases.push({
      uploadId: wrongPurpose.id,
      status: 404,
      code: "UPLOAD_NOT_FOUND",
    });
    const orphaned = await insertUpload({
      ownerId: customer.userId,
      orphanedAt: new Date(),
    });
    cases.push({
      uploadId: orphaned.id,
      status: 404,
      code: "UPLOAD_NOT_FOUND",
    });
    const attached = await insertUpload({
      ownerId: customer.userId,
      attachedTo: { kind: "request-item", id: new ObjectId(), at: new Date() },
    });
    cases.push({
      uploadId: attached.id,
      status: 409,
      code: "UPLOAD_ALREADY_ATTACHED",
    });

    for (const testCase of cases) {
      const res = await postRequest(customer.cookie, {
        ...baseCreateBody(),
        items: [
          itemFor("plastic", { wasteImageUploadId: testCase.uploadId }),
        ],
      });
      expect(res.status).toBe(testCase.status);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe(testCase.code);
      if (testCase.status === 422) {
        expectValidationError(res, "items.0.wasteImageUploadId");
      } else {
        const expectedPath = "items.0.wasteImageUploadId";
        expect(
          fieldErrors(res).some((field) => field.path === expectedPath),
        ).toBe(true);
      }
    }

    expect(await db.collection("collectionrequests").countDocuments({})).toBe(0);
    expect(await db.collection("counters").countDocuments({})).toBe(0);
    // Foreign and unattached uploads are never modified by a rejected request.
    const foreignStored = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(foreign.id) });
    expect(foreignStored?.attachedTo).toBeNull();
    expect(foreignStored?.orphanedAt).toBeNull();
  });

  it("validates all images before attaching any so a failed submission claims nothing", async () => {
    const customer = await createUser("customer");
    const other = await createUser("customer");
    const own = await insertUpload({ ownerId: customer.userId });
    const foreign = await insertUpload({ ownerId: other.userId });

    const res = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [
        itemFor("plastic", { wasteImageUploadId: own.id }),
        itemFor("paper", { wasteImageUploadId: foreign.id }),
      ],
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("UPLOAD_NOT_FOUND");
    expect(fieldErrors(res)).toEqual([
      {
        path: "items.1.wasteImageUploadId",
        message: "The selected image could not be found.",
      },
    ]);
    const ownStored = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(own.id) });
    expect(ownStored?.attachedTo).toBeNull();
    expect(ownStored?.orphanedAt).toBeNull();
    expect(await db.collection("collectionrequests").countDocuments({})).toBe(0);
    expect(await db.collection("counters").countDocuments({})).toBe(0);
  });

  it("attaches a claimed upload to its item and refuses reuse on another request", async () => {
    const customer = await createUser("customer");
    const upload = await insertUpload({ ownerId: customer.userId });
    const first = await createRequest(customer, {
      items: [
        itemFor("plastic", {
          estimatedGrams: 1000,
          wasteImageUploadId: upload.id,
        }),
      ],
    });
    const stored = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(upload.id) });
    expect(stored?.attachedTo).toMatchObject({
      kind: "request-item",
      id: new ObjectId(first.items[0]!.id),
    });
    expect(stored?.orphanedAt).toBeNull();

    const reuse = await postRequest(customer.cookie, {
      ...baseCreateBody(),
      items: [
        itemFor("paper", { estimatedGrams: 1000, wasteImageUploadId: upload.id }),
      ],
    });
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.code).toBe("UPLOAD_ALREADY_ATTACHED");
    expect(fieldErrors(reuse)).toEqual([
      {
        path: "items.0.wasteImageUploadId",
        message: "This image is already attached to another record.",
      },
    ]);
    expect(await db.collection("collectionrequests").countDocuments({})).toBe(1);
    const counter = await db
      .collection("counters")
      .findOne({ _id: `request:${dhakaYear()}` as unknown as ObjectId });
    expect(counter?.seq).toBe(1);
    const stillAttached = await db
      .collection("uploads")
      .findOne({ _id: new ObjectId(upload.id) });
    expect(stillAttached?.attachedTo).toMatchObject({
      kind: "request-item",
      id: new ObjectId(first.items[0]!.id),
    });
    expect(stillAttached?.orphanedAt).toBeNull();
  });
});

describe("customer request list, search, filters, sorting and pagination", () => {
  it("lists only own requests as summaries, newest first", async () => {
    const alice = await createUser("customer", {}, { name: "Alice" });
    const bob = await createUser("customer", {}, { name: "Bob" });
    const first = await createRequest(alice, {
      items: [
        itemFor("plastic", { estimatedGrams: 500 }),
        itemFor("paper", { estimatedGrams: 1500 }),
      ],
      preferredDate: pickupDate(1),
      preferredTimeSlot: "MORNING",
    });
    const second = await createRequest(alice, {
      items: [itemFor("glass", { estimatedGrams: 2500 })],
      preferredDate: pickupDate(3),
      preferredTimeSlot: "EVENING",
    });
    await createRequest(bob, {
      items: [itemFor("metal", { estimatedGrams: 1000 })],
    });

    const aliceList = await authed(
      "get",
      "/api/customer/requests",
      alice.cookie,
    );
    expect(aliceList.status).toBe(200);
    expect(aliceList.headers["cache-control"]).toBe("no-store");
    expect(aliceList.body.meta).toEqual({
      page: 1,
      limit: 10,
      total: 2,
      pages: 1,
    });
    expect(aliceList.body.data.map((row: { id: string }) => row.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(aliceList.body.data[0]).toEqual({
      id: second.id,
      requestNumber: second.requestNumber,
      status: "REQUESTED",
      paymentStatus: "UNPAID",
      estimatedFeePoisha: 2000,
      finalFeePoisha: null,
      itemCount: 1,
      totalEstimatedGrams: 2500,
      preferredDate: pickupDate(3),
      preferredTimeSlot: "EVENING",
      createdAt: second.createdAt,
      updatedAt: second.updatedAt,
    });
    expectKeys(aliceList.body.data[0], SUMMARY_KEYS);
    expect(aliceList.body.data[1]).toMatchObject({
      id: first.id,
      itemCount: 2,
      totalEstimatedGrams: 2000,
      estimatedFeePoisha: 1250 + 1800,
    });
    expect(JSON.stringify(aliceList.body)).not.toContain("items");
    expect(JSON.stringify(aliceList.body)).not.toContain("customerSnapshot");
    expect(JSON.stringify(aliceList.body)).not.toContain("timeline");

    const bobList = await authed("get", "/api/customer/requests", bob.cookie);
    expect(bobList.body.meta.total).toBe(1);
    expect(bobList.body.data[0].id).not.toBe(first.id);
    expect(bobList.body.data[0].id).not.toBe(second.id);
  });

  it("searches own request numbers literally and case-insensitively and combines with status filter", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("customer");
    const one = await createRequest(alice);
    const two = await createRequest(alice);
    const three = await createRequest(alice);
    await createRequest(bob);
    await setRequestFields(one.id, { status: "APPROVED" });

    const list = async (query: string, cookie = alice.cookie) =>
      await authed("get", `/api/customer/requests${query}`, cookie);

    const byFragment = await list(`?q=${encodeURIComponent("000002")}`);
    expect(byFragment.status).toBe(200);
    expect(byFragment.body.data.map((row: { id: string }) => row.id)).toEqual([
      two.id,
    ]);

    const byLowercase = await list(
      `?q=${encodeURIComponent(two.requestNumber.toLowerCase())}`,
    );
    expect(byLowercase.body.data.map((row: { id: string }) => row.id)).toEqual([
      two.id,
    ]);

    const byPrefix = await list(
      `?q=${encodeURIComponent(`bs-${dhakaYear()}-`)}`,
    );
    expect(byPrefix.body.meta.total).toBe(3);

    const trimmed = await list("?q=%20%20000001%20");
    expect(trimmed.body.data.map((row: { id: string }) => row.id)).toEqual([
      one.id,
    ]);

    for (const literal of [".*", "[", "(", "\\d+"]) {
      const escaped = await list(`?q=${encodeURIComponent(literal)}`);
      expect(escaped.status).toBe(200);
      expect(escaped.body.data).toEqual([]);
      expect(escaped.body.meta.total).toBe(0);
    }

    const combined = await list(
      `?q=${encodeURIComponent(three.requestNumber)}&status=APPROVED`,
    );
    expect(combined.status).toBe(200);
    expect(combined.body.data).toEqual([]);
    expect(combined.body.meta.total).toBe(0);

    const approved = await list("?status=APPROVED");
    expect(approved.body.data.map((row: { id: string }) => row.id)).toEqual([
      one.id,
    ]);

    const cancelled = await list("?status=CANCELLED");
    expect(cancelled.body.data).toEqual([]);
    expect(cancelled.body.meta.total).toBe(0);

    // Another customer's request number is not discoverable through search.
    const foreignSearch = await list(
      `?q=${encodeURIComponent(one.requestNumber)}`,
      bob.cookie,
    );
    expect(foreignSearch.body.data).toEqual([]);
    expect(foreignSearch.body.meta.total).toBe(0);
  });

  it("sorts by createdAt or preferredDate in both directions", async () => {
    const customer = await createUser("customer");
    const first = await createRequest(customer, { preferredDate: pickupDate(5) });
    const second = await createRequest(customer, { preferredDate: pickupDate(1) });
    const third = await createRequest(customer, { preferredDate: pickupDate(3) });

    const list = async (query: string) =>
      await authed(
        "get",
        `/api/customer/requests${query}`,
        customer.cookie,
      );

    const createdAtAsc = await list("?sortBy=createdAt&sortOrder=asc");
    expect(createdAtAsc.body.data.map((row: { id: string }) => row.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    const createdAtDefault = await list("");
    expect(
      createdAtDefault.body.data.map((row: { id: string }) => row.id),
    ).toEqual([third.id, second.id, first.id]);

    const preferredAsc = await list("?sortBy=preferredDate&sortOrder=asc");
    expect(preferredAsc.body.data.map((row: { id: string }) => row.id)).toEqual([
      second.id,
      third.id,
      first.id,
    ]);
    const preferredDesc = await list("?sortBy=preferredDate&sortOrder=desc");
    expect(preferredDesc.body.data.map((row: { id: string }) => row.id)).toEqual([
      first.id,
      third.id,
      second.id,
    ]);
  });

  it("paginates own results and rejects invalid or unknown query parameters", async () => {
    const customer = await createUser("customer");
    const created: Array<{ id: string }> = [];
    for (let index = 0; index < 12; index += 1) {
      created.push(await createRequest(customer));
    }

    const list = async (query: string) =>
      await authed(
        "get",
        `/api/customer/requests${query}`,
        customer.cookie,
      );

    const pageOne = await list("");
    expect(pageOne.status).toBe(200);
    expect(pageOne.body.data).toHaveLength(10);
    expect(pageOne.body.meta).toEqual({
      page: 1,
      limit: 10,
      total: 12,
      pages: 2,
    });
    expect(pageOne.body.data[0].id).toBe(created[11]!.id);

    const pageTwo = await list("?page=2");
    expect(pageTwo.body.data).toHaveLength(2);
    expect(pageTwo.body.data.map((row: { id: string }) => row.id)).toEqual([
      created[1]!.id,
      created[0]!.id,
    ]);
    expect(pageTwo.body.meta).toEqual({
      page: 2,
      limit: 10,
      total: 12,
      pages: 2,
    });

    const limited = await list("?limit=5&page=3");
    expect(limited.body.data).toHaveLength(2);
    expect(limited.body.data.map((row: { id: string }) => row.id)).toEqual([
      created[1]!.id,
      created[0]!.id,
    ]);
    expect(limited.body.meta).toEqual({
      page: 3,
      limit: 5,
      total: 12,
      pages: 3,
    });

    const pastEnd = await list("?page=99");
    expect(pastEnd.status).toBe(200);
    expect(pastEnd.body.data).toEqual([]);
    expect(pastEnd.body.meta).toEqual({
      page: 99,
      limit: 10,
      total: 12,
      pages: 2,
    });

    const maxLimit = await list("?limit=50");
    expect(maxLimit.status).toBe(200);
    expect(maxLimit.body.data).toHaveLength(12);
    expect(maxLimit.body.meta.limit).toBe(50);

    const invalidQueries = [
      "?page=0",
      "?page=abc",
      "?page=1.5",
      "?page=10001",
      "?limit=0",
      "?limit=51",
      "?limit=ten",
      "?status=DONE",
      "?status=requested",
      "?sortBy=status",
      "?sortOrder=up",
      `?q=${"x".repeat(101)}`,
      "?unknown=1",
      "?status=REQUESTED&status=CANCELLED",
      "?page=1&page=2",
    ];
    for (const query of invalidQueries) {
      const res = await list(query);
      expectValidationError(res, (fieldErrors(res)[0] ?? { path: "" }).path);
    }
  });
});

describe("customer request detail isolation and serializer", () => {
  it("returns own detail only, hides foreign/malformed ids and exposes operator display only", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("customer");
    const admin = await createUser("admin");
    const operator = await createUser(
      "operator",
      {},
      { name: "Karim Collector", image: "https://i.ibb.co/s14/operator.jpg" },
    );
    const created = await createRequest(alice);

    const own = await authed(
      "get",
      `/api/customer/requests/${created.id}`,
      alice.cookie,
    );
    expect(own.status).toBe(200);
    expect(own.headers["cache-control"]).toBe("no-store");
    expectKeys(own.body.data, DETAIL_KEYS);
    expect(own.body.data.id).toBe(created.id);
    expect(own.body.data.operator).toBeNull();

    for (const id of [created.id, "not-an-id", new ObjectId().toString()]) {
      const foreign = await authed(
        "get",
        `/api/customer/requests/${id}`,
        bob.cookie,
      );
      expect(foreign.status).toBe(404);
      expect(foreign.headers["cache-control"]).toBe("no-store");
      expect(foreign.body.error).toEqual({
        code: "REQUEST_NOT_FOUND",
        message: "That collection request could not be found.",
      });
    }
    for (const path of [
      "/api/customer/requests/not-an-id",
      `/api/customer/requests/${new ObjectId().toString()}`,
    ]) {
      const missing = await authed("get", path, alice.cookie);
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe("REQUEST_NOT_FOUND");
    }

    const assignedAt = new Date();
    await setRequestFields(
      created.id,
      {
        status: "APPROVED",
        operator: new ObjectId(operator.userId),
        assignedAt,
        assignedBy: new ObjectId(admin.userId),
        timeline: [
          created.timeline[0],
          {
            type: "APPROVED",
            at: assignedAt,
            byRole: "admin",
            byUser: new ObjectId(admin.userId),
            message: "Approved and assigned.",
            meta: { operatorId: operator.userId },
          },
        ],
      },
    );

    const withOperator = await authed(
      "get",
      `/api/customer/requests/${created.id}`,
      alice.cookie,
    );
    expect(withOperator.status).toBe(200);
    expect(withOperator.body.data.status).toBe("APPROVED");
    expect(withOperator.body.data.operator).toEqual({
      name: "Karim Collector",
      phone: "01712345678",
      image: "https://i.ibb.co/s14/operator.jpg",
    });
    expect(withOperator.body.data.timeline).toHaveLength(2);
    expect(withOperator.body.data.timeline[1]).toMatchObject({
      type: "APPROVED",
      byRole: "admin",
      message: "Approved and assigned.",
    });
    expectKeys(withOperator.body.data.timeline[1], [
      "at",
      "byRole",
      "message",
      "type",
    ]);
    const serialized = JSON.stringify(withOperator.body);
    for (const forbidden of [
      "assignedBy",
      "byUser",
      "operatorId",
      "meta",
      "assignedAt",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe("customer cancellation", () => {
  it("cancels a REQUESTED request with reason, timeline and no unnecessary notifications", async () => {
    const customer = await createUser("customer");
    const admin = await createUser("admin");
    const created = await createRequest(customer);
    expect(await notificationsFor(admin.userId)).toHaveLength(1);

    const res = await authed(
      "post",
      `/api/customer/requests/${created.id}/cancel`,
      customer.cookie,
    ).send({ reason: "  Changed my mind  " });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expectKeys(data, DETAIL_KEYS);
    expect(data.status).toBe("CANCELLED");
    expect(data.paymentStatus).toBe("UNPAID");
    expect(data.cancellation).toEqual({
      byRole: "customer",
      reason: "Changed my mind",
      at: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(data.cancellation.at))).toBe(false);
    expect(data.timeline).toHaveLength(2);
    expect(data.timeline[1]).toMatchObject({
      type: "CANCELLED",
      byRole: "customer",
      message: "Cancelled by customer.",
    });
    expectKeys(data.cancellation, ["at", "byRole", "reason"]);
    expect(JSON.stringify(res.body)).not.toContain("byUser");

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("CANCELLED");
    expect(raw?.paymentStatus).toBe("UNPAID");
    expect(raw?.cancellation).toMatchObject({
      byRole: "customer",
      byUser: new ObjectId(customer.userId),
      reason: "Changed my mind",
    });
    expect(raw?.timeline).toHaveLength(2);
    expect(raw?.timeline[1]).toMatchObject({
      type: "CANCELLED",
      byRole: "customer",
      byUser: new ObjectId(customer.userId),
      message: "Cancelled by customer.",
      meta: { reason: "Changed my mind" },
    });

    // The customer is the actor and no operator is assigned; admins are never
    // notified for cancellations, so only the creation notification exists.
    expect(await notificationsFor(admin.userId)).toHaveLength(1);
    expect(await notificationsFor(customer.userId)).toHaveLength(0);
    const cancelledNotifications = await db
      .collection("notifications")
      .countDocuments({ type: "REQUEST_CANCELLED" });
    expect(cancelledNotifications).toBe(0);

    // A second cancel is a state conflict, not another timeline entry.
    const again = await authed(
      "post",
      `/api/customer/requests/${created.id}/cancel`,
      customer.cookie,
    ).send({ reason: "Try again" });
    expect(again.status).toBe(409);
    expect(again.headers["cache-control"]).toBe("no-store");
    expect(again.body.error.code).toBe("REQUEST_NOT_CANCELLABLE");
    const unchanged = await dbRequest(created.id);
    expect(unchanged?.timeline).toHaveLength(2);
    expect(unchanged?.cancellation).toMatchObject({ reason: "Changed my mind" });
  });

  it("allows cancellation from REQUESTED, APPROVED and SCHEDULED only", async () => {
    const customer = await createUser("customer");
    const operator = await createUser("operator", {}, { name: "Operator One" });

    for (const status of ["REQUESTED", "APPROVED", "SCHEDULED"] as const) {
      const created = await createRequest(customer);
      const set: Record<string, unknown> = { status };
      if (status !== "REQUESTED") {
        set.operator = new ObjectId(operator.userId);
      }
      await setRequestFields(created.id, set);
      const res = await authed(
        "post",
        `/api/customer/requests/${created.id}/cancel`,
        customer.cookie,
      ).send({ reason: `Cancel while ${status}` });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("CANCELLED");
      expect(res.body.data.cancellation.reason).toBe(`Cancel while ${status}`);
      if (status !== "REQUESTED") {
        expect(res.body.data.operator).toEqual({
          name: "Operator One",
          phone: "01712345678",
          image: null,
        });
      }
    }

    for (const status of [
      "REJECTED",
      "COLLECTED",
      "AWAITING_PAYMENT",
      "PAID",
      "COMPLETED",
      "CANCELLED",
    ] as const) {
      const created = await createRequest(customer);
      await setRequestFields(created.id, { status });
      const res = await authed(
        "post",
        `/api/customer/requests/${created.id}/cancel`,
        customer.cookie,
      ).send({ reason: `Cannot cancel ${status}` });
      expect(res.status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("REQUEST_NOT_CANCELLABLE");
      const raw = await dbRequest(created.id);
      expect(raw?.status).toBe(status);
      expect(raw?.cancellation).toBeNull();
      expect(raw?.timeline).toHaveLength(1);
      expect(raw?.cancellation).toBeNull();
    }
  });

  it("notifies the assigned operator when the customer cancels an APPROVED request", async () => {
    const customer = await createUser("customer", {}, { name: "Nadia Customer" });
    const admin = await createUser("admin");
    const operator = await createUser(
      "operator",
      {},
      { name: "Karim Collector" },
    );
    const created = await createRequest(customer);
    await setRequestFields(created.id, {
      status: "APPROVED",
      operator: new ObjectId(operator.userId),
      assignedAt: new Date(),
    });

    const res = await authed(
      "post",
      `/api/customer/requests/${created.id}/cancel`,
      customer.cookie,
    ).send({ reason: "Pickup timing no longer works" });
    expect(res.status).toBe(200);

    const operatorRows = await notificationsFor(operator.userId);
    expect(operatorRows).toHaveLength(1);
    expect(operatorRows[0]).toMatchObject({
      type: "REQUEST_CANCELLED",
      title: "A pickup was cancelled",
      link: `/operator/requests/${created.id}`,
      dedupeKey: `REQUEST_CANCELLED:${created.id}:${operator.userId}`,
    });
    expect(String(operatorRows[0]!.body)).toContain(created.requestNumber);
    expect(String(operatorRows[0]!.body)).toContain("Nadia Customer");
    expect(String(operatorRows[0]!.body)).toContain(
      "Pickup timing no longer works",
    );
    // Customer actor and admins are not notified of the cancellation.
    expect(await notificationsFor(customer.userId)).toHaveLength(0);
    const adminRows = await notificationsFor(admin.userId);
    expect(adminRows).toHaveLength(1);
    expect(adminRows[0]?.type).toBe("REQUEST_CREATED");
  });

  it("enforces ownership, malformed ids and cancellation body validation", async () => {
    const alice = await createUser("customer");
    const bob = await createUser("customer");
    const created = await createRequest(alice);

    for (const id of [created.id, "not-an-id", new ObjectId().toString()]) {
      const foreign = await authed(
        "post",
        `/api/customer/requests/${id}/cancel`,
        bob.cookie,
      ).send({ reason: "Not mine" });
      expect(foreign.status).toBe(404);
      expect(foreign.headers["cache-control"]).toBe("no-store");
      expect(foreign.body.error.code).toBe("REQUEST_NOT_FOUND");
    }
    const unchanged = await dbRequest(created.id);
    expect(unchanged?.status).toBe("REQUESTED");
    expect(unchanged?.cancellation).toBeNull();
    expect(unchanged?.timeline).toHaveLength(1);

    const invalidBodies: Array<{
      body: unknown;
      path: string;
      message?: string;
      send?: boolean;
    }> = [
      { body: {}, path: "reason" },
      { body: { reason: "" }, path: "reason" },
      { body: { reason: "     " }, path: "reason" },
      { body: { reason: 123 }, path: "reason" },
      { body: { reason: "x".repeat(501) }, path: "reason" },
      { body: { reason: "Valid", status: "CANCELLED" }, path: "", message: "status" },
      { body: { reason: "Valid", byRole: "admin" }, path: "", message: "byRole" },
      { body: undefined, path: "reason", message: "required", send: false },
    ];
    for (const testCase of invalidBodies) {
      const req = authed(
        "post",
        `/api/customer/requests/${created.id}/cancel`,
        alice.cookie,
      );
      const res =
        testCase.send === false ? await req : await req.send(testCase.body as object);
      expectValidationError(res, testCase.path, testCase.message);
    }
    const still = await dbRequest(created.id);
    expect(still?.status).toBe("REQUESTED");
    expect(still?.cancellation).toBeNull();
    expect(still?.timeline).toHaveLength(1);
  });

  it("lets exactly one of two concurrent cancellations win and notifies once", async () => {
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const created = await createRequest(customer);
    await setRequestFields(created.id, {
      status: "APPROVED",
      operator: new ObjectId(operator.userId),
      assignedAt: new Date(),
    });

    const [first, second] = await Promise.all([
      authed(
        "post",
        `/api/customer/requests/${created.id}/cancel`,
        customer.cookie,
      ).send({ reason: "First reason" }),
      authed(
        "post",
        `/api/customer/requests/${created.id}/cancel`,
        customer.cookie,
      ).send({ reason: "Second reason" }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 409 ? first : second;
    expect(loser.body.error.code).toBe("REQUEST_NOT_CANCELLABLE");
    expect(winner.body.data.status).toBe("CANCELLED");

    const raw = await dbRequest(created.id);
    expect(raw?.status).toBe("CANCELLED");
    expect(raw?.cancellation?.reason).toBe(winner.body.data.cancellation.reason);
    const cancelledTimeline = (
      (raw?.timeline ?? []) as Array<{ type: string }>
    ).filter((entry) => entry.type === "CANCELLED");
    expect(cancelledTimeline).toHaveLength(1);
    expect((raw?.timeline ?? []).length).toBe(2);
    const operatorRows = await notificationsFor(operator.userId);
    expect(operatorRows).toHaveLength(1);
    expect(operatorRows[0]?.type).toBe("REQUEST_CANCELLED");
  });
});

describe("request model indexes", () => {
  it("creates the unique request number and query indexes", async () => {
    const indexes = await CollectionRequestModel.collection.indexes();
    const byName = new Map(indexes.map((index) => [String(index.name), index]));
    expect(byName.get("requestNumber_1")?.unique).toBe(true);
    for (const name of [
      "customer_1_createdAt_-1__id_-1",
      "customer_1_status_1_pickup.preferredDate_1",
      "operator_1_status_1_createdAt_-1",
      "status_1_createdAt_-1",
      "paymentStatus_1_createdAt_-1",
      "serviceArea.id_1_createdAt_-1",
    ]) {
      expect(byName.has(name), `missing index ${name}`).toBe(true);
    }
  });
});
