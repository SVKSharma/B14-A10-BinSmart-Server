import { ObjectId, type Db } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetAuthRuntime } from "../src/config/auth.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { CollectionRequestModel } from "../src/models/collection-request.js";
import { PaymentModel } from "../src/models/payment.js";
import { bearerFromSessionCookie } from "./helpers/auth.js";

const ORIGIN = env.clientUrl;
const TEST_PASSWORD = "S31_SECRET_PASSWORD_7Q2W";
const app = createApp({ rateLimit: { limit: 10_000, windowMs: 60_000 } });

let db: Db;
let emailCounter = 0;
let requestCounter = 0;
let paymentCounter = 0;

type Role = "customer" | "operator" | "admin";

interface TestUser {
  auth: string;
  cookie: string;
  userId: string;
  email: string;
  name: string;
  role: Role;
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

async function createUser(
  role: Role = "customer",
  overrides: Record<string, unknown> = {},
): Promise<TestUser> {
  emailCounter += 1;
  const name = `S31 ${role} ${emailCounter}`;
  const email = String(
    overrides.email ?? `s31${role}${emailCounter}@example.com`,
  ).toLowerCase();
  const res = await request(app)
    .post("/api/auth/sign-up/email")
    .set("Origin", ORIGIN)
    .send({
      name,
      email,
      password: TEST_PASSWORD,
      phone: "01712345678",
      ...overrides,
    });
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
  return { auth, cookie, userId, email, name, role };
}

function authed(path: string, auth?: string) {
  const req = request(app).get(path);
  if (auth) req.set("Authorization", auth);
  return req;
}

interface SeedItemOptions {
  name?: string;
  estimatedGrams?: number;
  actualGrams?: number | null;
  recyclableGrams?: number | null;
  nonRecyclableGrams?: number | null;
  processingStatus?: "PENDING" | "PROCESSED";
  recyclingCenter?: { id: ObjectId; name: string; address: string } | null;
}

function makeItem(overrides: SeedItemOptions = {}) {
  const name = overrides.name ?? "Plastic";
  const slug = name.toLowerCase();
  return {
    _id: new ObjectId(),
    category: new ObjectId(),
    categorySnapshot: {
      name,
      slug,
      image: { url: `https://example.com/${slug}.jpg`, publicId: slug },
    },
    unitPricePoishaPerKg: 2000,
    estimatedGrams: overrides.estimatedGrams ?? 2000,
    description: null,
    wasteImage: null,
    actualGrams:
      overrides.actualGrams === undefined ? 2000 : overrides.actualGrams,
    recyclableGrams: overrides.recyclableGrams ?? null,
    nonRecyclableGrams: overrides.nonRecyclableGrams ?? null,
    processingStatus: overrides.processingStatus ?? "PENDING",
    recyclingCenter: overrides.recyclingCenter ?? null,
    processingNotes: null,
    processedAt: null,
    processedBy: null,
  };
}

interface SeedRequestOptions {
  customer: TestUser;
  operator?: TestUser;
  status?: string;
  paymentStatus?: string;
  items?: ReturnType<typeof makeItem>[];
  collectedAt?: Date | null;
  area?: { id: ObjectId; name: string; city: string };
  createdAt?: Date;
  finalFeePoisha?: number | null;
}

async function seedRequest(options: SeedRequestOptions) {
  requestCounter += 1;
  const now = new Date();
  const createdAt = options.createdAt ?? now;
  const area = options.area ?? {
    id: new ObjectId(),
    name: "Dhanmondi",
    city: "Dhaka",
  };
  const collectedAt =
    options.collectedAt === undefined ? null : options.collectedAt;
  const customerId = new ObjectId(options.customer.userId);
  const doc = {
    _id: new ObjectId(),
    requestNumber: `BS-2026-${String(requestCounter).padStart(6, "0")}`,
    customer: customerId,
    customerSnapshot: {
      name: options.customer.name,
      email: options.customer.email,
      phone: "01712345678",
    },
    serviceArea: area,
    pickup: {
      addressLine: "House 12, Road 5, Dhanmondi",
      preferredDate: "2026-12-27",
      preferredTimeSlot: "MORNING",
      instructions: null,
    },
    items: options.items ?? [makeItem()],
    operator: options.operator ? new ObjectId(options.operator.userId) : null,
    assignedAt: options.operator ? createdAt : null,
    assignedBy: options.operator ? new ObjectId() : null,
    schedule: null,
    status: options.status ?? "REQUESTED",
    paymentStatus: options.paymentStatus ?? "UNPAID",
    estimatedFeePoisha: 4000,
    finalFeePoisha: options.finalFeePoisha ?? null,
    collection:
      collectedAt === null
        ? null
        : {
            proofImage: null,
            notes: null,
            collectedAt,
            collectedBy: options.operator
              ? new ObjectId(options.operator.userId)
              : null,
          },
    rejectionReason: null,
    rejectedAt: null,
    cancellation: null,
    paidAt: null,
    completedAt: null,
    timeline: [
      {
        type: "CREATED",
        at: createdAt,
        byRole: "customer",
        byUser: customerId,
        message: "Request submitted.",
      },
    ],
    createdAt,
    updatedAt: createdAt,
  };
  await db.collection("collectionrequests").insertOne(doc);
  return { id: doc._id.toString(), requestNumber: doc.requestNumber };
}

async function seedPayment(options: {
  customer: TestUser;
  requestId: string;
  requestNumber: string;
  amountPoisha: number;
  status?: "SUCCESS" | "FAILED";
  verifiedAt?: Date | null;
}) {
  paymentCounter += 1;
  const now = new Date();
  const status = options.status ?? "SUCCESS";
  const verifiedAt =
    options.verifiedAt === undefined
      ? status === "SUCCESS"
        ? now
        : null
      : options.verifiedAt;
  const doc = {
    _id: new ObjectId(),
    request: new ObjectId(options.requestId),
    customer: new ObjectId(options.customer.userId),
    requestNumber: options.requestNumber,
    provider: "sslcommerz",
    tranId: `S31PAY${String(paymentCounter).padStart(10, "0")}`,
    providerSessionId: null,
    checkoutUrl: null,
    amountPoisha: options.amountPoisha,
    currency: "BDT",
    status,
    verifiedAt,
    providerStatus: status === "SUCCESS" ? "VALID" : null,
    providerValidationId: null,
    providerBankTranId: null,
    providerMethod: null,
    failureCode: null,
    reviewReason: null,
    timeline: [{ type: "CREATED", at: now, message: "Payment attempt created." }],
    createdAt: now,
    updatedAt: now,
  };
  await db.collection("payments").insertOne(doc);
  return doc._id.toString();
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  await Promise.all([CollectionRequestModel.init(), PaymentModel.init()]);
});

beforeEach(async () => {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "collectionrequests",
      "payments",
      "notifications",
      "counters",
    ].map((name) => db.collection(name).deleteMany({})),
  );
  emailCounter = 0;
  requestCounter = 0;
  paymentCounter = 0;
});

afterAll(async () => {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "collectionrequests",
      "payments",
      "notifications",
      "counters",
    ].map((name) => db.collection(name).deleteMany({})),
  );
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("dashboard access control", () => {
  it("enforces authentication, role boundaries, complete profile and disabled accounts on every dashboard route", async () => {
    const admin = await createUser("admin");
    const operator = await createUser("operator");
    const customer = await createUser("customer");
    const incomplete = await createUser("customer");
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(incomplete.userId) },
        { $set: { phone: "" } },
      );

    const routes = [
      { path: "/api/customer/dashboard", allowed: customer },
      { path: "/api/operator/dashboard", allowed: operator },
      { path: "/api/admin/dashboard", allowed: admin },
    ];

    for (const route of routes) {
      const guest = await authed(route.path);
      expect(guest.status).toBe(401);
      expect(guest.body.error.code).toBe("UNAUTHENTICATED");
      expect(guest.headers["cache-control"]).toBe("no-store");

      const allowed = await authed(route.path, route.allowed.auth);
      expect(allowed.status).toBe(200);
      expect(allowed.headers["cache-control"]).toBe("no-store");
    }

    // Every role is refused by the other two dashboards.
    for (const [route, user] of [
      [routes[0]!, operator],
      [routes[0]!, admin],
      [routes[1]!, customer],
      [routes[1]!, admin],
      [routes[2]!, customer],
      [routes[2]!, operator],
    ] as const) {
      const res = await authed(route.path, user.auth);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
      expect(res.headers["cache-control"]).toBe("no-store");
    }

    const blocked = await authed(routes[0]!.path, incomplete.auth);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("PROFILE_INCOMPLETE");

    // A disabled account is rejected immediately on its own dashboard.
    for (const route of routes) {
      await db
        .collection("user")
        .updateOne(
          { _id: new ObjectId(route.allowed.userId) },
          { $set: { disabledAt: new Date() } },
        );
      const disabled = await authed(route.path, route.allowed.auth);
      expect(disabled.status).toBe(403);
      expect(disabled.body.error.code).toBe("ACCOUNT_DISABLED");
      await db
        .collection("user")
        .updateOne(
          { _id: new ObjectId(route.allowed.userId) },
          { $set: { disabledAt: null } },
        );
    }
  });
});

describe("dashboard data scoping", () => {
  it("pins customer and operator dashboards to the caller and ignores client-supplied scope", async () => {
    const customerA = await createUser("customer");
    const customerB = await createUser("customer");
    const operatorA = await createUser("operator");
    const operatorB = await createUser("operator");
    const admin = await createUser("admin");

    const areaA = { id: new ObjectId(), name: "Dhanmondi", city: "Dhaka" };
    const areaB = { id: new ObjectId(), name: "Uttara", city: "Dhaka" };
    const centerA = {
      id: new ObjectId(),
      name: "Green Center",
      address: "Road 1, Dhanmondi",
    };
    const centerB = {
      id: new ObjectId(),
      name: "Metro Recyclers",
      address: "Road 9, Uttara",
    };
    const now = new Date();

    const requestA1 = await seedRequest({
      customer: customerA,
      operator: operatorA,
      status: "COMPLETED",
      paymentStatus: "PAID",
      area: areaA,
      collectedAt: now,
      finalFeePoisha: 125_050,
      items: [
        makeItem({
          name: "Plastic",
          estimatedGrams: 2000,
          actualGrams: 2000,
          recyclableGrams: 1500,
          nonRecyclableGrams: 500,
          processingStatus: "PROCESSED",
          recyclingCenter: centerA,
        }),
      ],
    });
    const requestA2 = await seedRequest({
      customer: customerA,
      operator: operatorA,
      status: "SCHEDULED",
      paymentStatus: "UNPAID",
      area: areaA,
      items: [
        makeItem({ name: "Paper", estimatedGrams: 1000, actualGrams: null }),
      ],
    });
    const requestB1 = await seedRequest({
      customer: customerB,
      operator: operatorB,
      status: "COMPLETED",
      paymentStatus: "PAID",
      area: areaB,
      collectedAt: now,
      finalFeePoisha: 90_000,
      items: [
        makeItem({
          name: "Glass",
          estimatedGrams: 5000,
          actualGrams: 5000,
          recyclableGrams: 4000,
          nonRecyclableGrams: 1000,
          processingStatus: "PROCESSED",
          recyclingCenter: centerB,
        }),
      ],
    });

    await seedPayment({
      customer: customerA,
      requestId: requestA1.id,
      requestNumber: requestA1.requestNumber,
      amountPoisha: 125_050,
    });
    await seedPayment({
      customer: customerB,
      requestId: requestB1.id,
      requestNumber: requestB1.requestNumber,
      amountPoisha: 90_000,
    });
    await seedPayment({
      customer: customerA,
      requestId: requestA2.id,
      requestNumber: requestA2.requestNumber,
      amountPoisha: 500,
      status: "FAILED",
      verifiedAt: null,
    });

    // Customer A sees only own requests and own verified payments, even with a
    // forged scope query parameter.
    const customerARes = await authed(
      `/api/customer/dashboard?customerId=${customerB.userId}`,
      customerA.auth,
    );
    expect(customerARes.status).toBe(200);
    expect(customerARes.body.data.cards).toMatchObject({
      totalRequests: 2,
      pendingRequests: 0,
      scheduledPickups: 1,
      completedRequests: 1,
      totalWasteCollectedGrams: 2000,
      totalAmountPaidPoisha: 125_050,
    });
    const customerAIds = customerARes.body.data.recentRequests.map(
      (row: { id: string }) => row.id,
    );
    expect(customerAIds).toHaveLength(2);
    expect(new Set(customerAIds)).toEqual(
      new Set([requestA1.id, requestA2.id]),
    );
    expect(JSON.stringify(customerARes.body.data)).not.toContain(
      requestB1.requestNumber,
    );
    expect(customerARes.body.data.monthlyRequests).toHaveLength(12);
    expect(customerARes.body.data.monthlyRequests[11].count).toBe(2);

    const customerBRes = await authed(
      "/api/customer/dashboard",
      customerB.auth,
    );
    expect(customerBRes.status).toBe(200);
    expect(customerBRes.body.data.cards).toMatchObject({
      totalRequests: 1,
      completedRequests: 1,
      totalWasteCollectedGrams: 5000,
      totalAmountPaidPoisha: 90_000,
    });
    expect(
      customerBRes.body.data.recentRequests.map(
        (row: { id: string }) => row.id,
      ),
    ).toEqual([requestB1.id]);

    // Operator A sees only own assignments, even with another operator's id.
    const operatorARes = await authed(
      `/api/operator/dashboard?operatorId=${operatorB.userId}`,
      operatorA.auth,
    );
    expect(operatorARes.status).toBe(200);
    expect(operatorARes.body.data.cards).toMatchObject({
      totalAssignedRequests: 2,
      newAssignedRequests: 0,
      scheduledPickups: 1,
      collectedRequests: 1,
      completedRequests: 1,
      totalCollectedGrams: 2000,
    });
    expect(operatorARes.body.data.categoryDistribution).toEqual([
      {
        categoryId: expect.any(String),
        categoryName: "Plastic",
        categorySlug: "plastic",
        actualGrams: 2000,
        requestCount: 1,
      },
    ]);

    const operatorBRes = await authed(
      "/api/operator/dashboard",
      operatorB.auth,
    );
    expect(operatorBRes.status).toBe(200);
    expect(operatorBRes.body.data.cards.totalAssignedRequests).toBe(1);
    expect(operatorBRes.body.data.cards.totalCollectedGrams).toBe(5000);
    expect(
      operatorBRes.body.data.categoryDistribution.map(
        (row: { categoryName: string }) => row.categoryName,
      ),
    ).toEqual(["Glass"]);

    // Admin sees platform-wide aggregates; scope query params are ignored.
    const adminRes = await authed(
      `/api/admin/dashboard?customerId=${customerA.userId}`,
      admin.auth,
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.cards).toMatchObject({
      totalCustomers: 2,
      totalOperators: 2,
      activeOperators: 2,
      totalRequests: 3,
      pendingRequests: 0,
      scheduledPickups: 1,
      completedRequests: 2,
      totalWasteCollectedGrams: 7000,
      totalRecycledGrams: 5500,
      totalRevenuePoisha: 215_050,
    });
    expect(adminRes.body.data.recyclingBreakdown).toEqual({
      processedGrams: 7000,
      recyclableGrams: 5500,
      nonRecyclableGrams: 1500,
      awaitingProcessingGrams: 0,
    });
    const areaRows = adminRes.body.data.areaWise as Array<
      Record<string, unknown>
    >;
    expect(areaRows).toHaveLength(2);
    expect(areaRows.find((row) => row.name === "Dhanmondi")).toMatchObject({
      serviceAreaId: areaA.id.toString(),
      city: "Dhaka",
      requestCount: 2,
      collectedRequests: 1,
      collectedGrams: 2000,
      revenuePoisha: 125_050,
    });
    expect(areaRows.find((row) => row.name === "Uttara")).toMatchObject({
      serviceAreaId: areaB.id.toString(),
      requestCount: 1,
      collectedRequests: 1,
      collectedGrams: 5000,
      revenuePoisha: 90_000,
    });
    const centerRows = adminRes.body.data.centerPerformance as Array<
      Record<string, unknown>
    >;
    expect(centerRows).toHaveLength(2);
    expect(centerRows.find((row) => row.name === "Green Center")).toMatchObject({
      centerId: centerA.id.toString(),
      processedItemCount: 1,
      processedRequestCount: 1,
      processedGrams: 2000,
      recyclableGrams: 1500,
      nonRecyclableGrams: 500,
      recyclableRate: 0.75,
    });
    expect(adminRes.body.data.monthlyRequests[11].count).toBe(3);
    expect(adminRes.body.data.monthlyRevenue[11]).toMatchObject({
      amountPoisha: 215_050,
      paymentCount: 2,
    });
  });
});
