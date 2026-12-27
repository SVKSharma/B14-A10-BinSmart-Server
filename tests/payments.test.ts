import { ObjectId, type Db, type WithId, type Document } from "mongodb";
import request from "supertest";
import { bearerFromSessionCookie } from "./helpers/auth.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "../src/app.js";
import { resetAuthRuntime } from "../src/config/auth.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { CollectionRequestModel } from "../src/models/collection-request.js";
import { NotificationModel } from "../src/models/notification.js";
import { PaymentModel } from "../src/models/payment.js";
import {
  PaymentProviderUnavailableError,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type PaymentProviderAdapter,
  type VerifiedProviderOutcome,
  type VerifyCallbackInput,
} from "../src/services/payment-provider.js";

const ORIGIN = env.clientUrl;
const TEST_PASSWORD = "S21_SECRET_PASSWORD_8M4X";
const GATEWAY_URL_PREFIX = "https://sandbox.sslcommerz.com/EasyCheckOut/testbox/";

let db: Db;
let emailCounter = 0;
let requestCounter = 0;

type Role = "customer" | "operator" | "admin";

interface TestUser {
  cookie: string;
  userId: string;
  email: string;
  name: string;
  role: Role;
}

type OutcomeOverrides = Partial<VerifiedProviderOutcome> & {
  outcome: VerifiedProviderOutcome["outcome"];
};

function makeOutcome(overrides: OutcomeOverrides): VerifiedProviderOutcome {
  return {
    outcome: overrides.outcome,
    tranId: overrides.tranId ?? null,
    amountPoisha: overrides.amountPoisha ?? null,
    currency: overrides.currency ?? "BDT",
    providerStatus: overrides.providerStatus ?? "VALID",
    providerMethod: overrides.providerMethod ?? "VISA-Dutch Bangla",
    validationId: overrides.validationId ?? "VAL-2026-0001",
    providerBankTranId: overrides.providerBankTranId ?? "BANK-TRAN-0001",
    failureCode: overrides.failureCode ?? null,
  };
}

let providerConfigured = true;

const createCheckoutMock = vi.fn(
  async (input: CreateCheckoutInput): Promise<CreateCheckoutResult> => ({
    providerSessionId: `sess-${input.tranId}`,
    checkoutUrl: `${GATEWAY_URL_PREFIX}${input.tranId}`,
  }),
);
const verifyCallbackMock = vi.fn(
  async (_input: VerifyCallbackInput): Promise<VerifiedProviderOutcome> =>
    makeOutcome({ outcome: "UNVERIFIED" }),
);
const queryAttemptMock = vi.fn(
  async (_tranId: string): Promise<VerifiedProviderOutcome> =>
    makeOutcome({ outcome: "UNVERIFIED" }),
);

const fakeProvider: PaymentProviderAdapter = {
  id: "sslcommerz",
  label: "SSLCommerz",
  isConfigured: () => providerConfigured,
  createCheckout: (input) => createCheckoutMock(input),
  verifyCallback: (input) => verifyCallbackMock(input),
  queryAttempt: (tranId) => queryAttemptMock(tranId),
};

const app = createApp({
  rateLimit: { limit: 20_000, windowMs: 60_000 },
  paymentProvider: fakeProvider,
});

const PAYMENT_CHECKOUT_KEYS = [
  "amountPoisha",
  "checkoutUrl",
  "createdAt",
  "currency",
  "id",
  "provider",
  "providerLabel",
  "requestId",
  "requestNumber",
  "reused",
  "status",
  "tranId",
];

const PAYMENT_SUMMARY_KEYS = [
  "amountPoisha",
  "createdAt",
  "currency",
  "failureCode",
  "id",
  "method",
  "provider",
  "providerLabel",
  "requestId",
  "requestNumber",
  "status",
  "tranId",
  "updatedAt",
  "verifiedAt",
];

const PAYMENT_DETAIL_KEYS = [
  ...PAYMENT_SUMMARY_KEYS,
  "reviewReason",
  "timeline",
].sort();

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
  const name = `S21 ${role} ${emailCounter}`;
  const email = String(
    overrides.email ?? `s21${role}${emailCounter}@example.com`,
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

async function cleanAll() {
  await Promise.all(
    [
      "user",
      "session",
      "account",
      "verification",
      "uploads",
      "collectionrequests",
      "notifications",
      "counters",
      "payments",
    ].map((name) => db.collection(name).deleteMany({})),
  );
}

interface InsertedRequest {
  id: string;
  requestNumber: string;
}

async function insertRequest(
  customer: TestUser,
  overrides: Record<string, unknown> = {},
): Promise<InsertedRequest> {
  requestCounter += 1;
  const now = new Date();
  const _id = new ObjectId();
  const requestNumber = `BS-2026-${String(requestCounter).padStart(6, "0")}`;
  const operatorId = new ObjectId();
  const doc = {
    _id,
    requestNumber,
    customer: new ObjectId(customer.userId),
    customerSnapshot: {
      name: customer.name,
      email: customer.email,
      phone: "01712345678",
    },
    serviceArea: { id: new ObjectId(), name: "Dhanmondi", city: "Dhaka" },
    pickup: {
      addressLine: "House 12, Road 5, Dhanmondi",
      preferredDate: "2026-12-28",
      preferredTimeSlot: "MORNING",
      instructions: "Call on arrival",
    },
    items: [
      {
        _id: new ObjectId(),
        category: new ObjectId(),
        categorySnapshot: {
          name: "Plastic",
          slug: "plastic",
          image: {
            url: "https://example.com/plastic.jpg",
            publicId: "plastic",
          },
        },
        unitPricePoishaPerKg: 2000,
        estimatedGrams: 1500,
        description: "Clean bottles",
        wasteImage: null,
        actualGrams: 1500,
        recyclableGrams: 1200,
        nonRecyclableGrams: 300,
        processingStatus: "PROCESSED",
        recyclingCenter: null,
        processingNotes: null,
        processedAt: null,
      },
    ],
    operator: operatorId,
    assignedAt: now,
    assignedBy: new ObjectId(),
    schedule: {
      pickupDate: "2026-12-27",
      timeSlot: "MORNING",
      scheduledAt: now,
      scheduledBy: operatorId,
      updatedAt: now,
      updatedBy: operatorId,
    },
    status: "AWAITING_PAYMENT",
    paymentStatus: "UNPAID",
    estimatedFeePoisha: 125_050,
    finalFeePoisha: 125_050,
    collection: {
      collectedBy: operatorId,
      notes: "Collected from gate",
      proofImage: null,
      collectedAt: now,
    },
    rejectionReason: null,
    rejectedAt: null,
    cancellation: null,
    paidAt: null,
    completedAt: null,
    timeline: [
      {
        type: "FINAL_FEE_CONFIRMED",
        at: now,
        byRole: "operator",
        byUser: operatorId,
        message: "Final fee confirmed.",
      },
    ],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  await db.collection("collectionrequests").insertOne(doc);
  return { id: _id.toString(), requestNumber };
}

type LooseDoc = Record<string, unknown>;

async function dbRequest(id: string): Promise<LooseDoc | null> {
  return (await db
    .collection("collectionrequests")
    .findOne({ _id: new ObjectId(id) })) as unknown as LooseDoc | null;
}

async function dbPayment(id: string): Promise<LooseDoc | null> {
  return (await db
    .collection("payments")
    .findOne({ _id: new ObjectId(id) })) as unknown as LooseDoc | null;
}

async function allPayments(requestId: string): Promise<LooseDoc[]> {
  return (await db
    .collection("payments")
    .find({ request: new ObjectId(requestId) })
    .sort({ createdAt: 1, _id: 1 })
    .toArray()) as unknown as LooseDoc[];
}

async function paymentNotifications(
  requestId: string,
): Promise<Array<LooseDoc & { _id: WithId<Document> }>> {
  return (await db
    .collection("notifications")
    .find({ dedupeKey: { $regex: `^PAYMENT_COMPLETED:${requestId}:` } })
    .toArray()) as unknown as Array<LooseDoc & { _id: WithId<Document> }>;
}

async function notificationsForRequest(requestId: string): Promise<LooseDoc[]> {
  return (await db
    .collection("notifications")
    .find({ dedupeKey: { $regex: `:${requestId}:` } })
    .toArray()) as unknown as LooseDoc[];
}

function payNow(customer: TestUser, requestId: string, body?: unknown) {
  return authed(
    "post",
    `/api/customer/requests/${requestId}/pay`,
    customer.cookie,
  ).send(body ?? {});
}

async function openCheckout(customer: TestUser, requestId: string) {
  const res = await payNow(customer, requestId);
  expect(res.status).toBe(200);
  return res.body.data as {
    id: string;
    requestId: string;
    requestNumber: string;
    tranId: string;
    amountPoisha: number;
    currency: string;
    provider: string;
    providerLabel: string;
    status: string;
    checkoutUrl: string;
    reused: boolean;
    createdAt: string;
  };
}

function ipn(payload: Record<string, string>) {
  return request(app)
    .post("/api/payments/sslcommerz/ipn")
    .type("form")
    .send(payload);
}

function returnCallback(
  hint: "success" | "fail" | "cancel",
  payload: Record<string, string>,
) {
  return request(app)
    .post(`/api/payments/sslcommerz/${hint}`)
    .type("form")
    .send(payload);
}

function expectPaid(
  requestDoc: LooseDoc,
  timelineEntries: number,
): void {
  expect(requestDoc.status).toBe("PAID");
  expect(requestDoc.paymentStatus).toBe("PAID");
  expect(requestDoc.paidAt).toBeInstanceOf(Date);
  const timeline = requestDoc.timeline as Array<Record<string, unknown>>;
  const paymentEntries = timeline.filter(
    (entry) => entry.type === "PAYMENT_COMPLETED",
  );
  expect(paymentEntries).toHaveLength(timelineEntries);
  const entry = paymentEntries[0]!;
  expect(entry.byRole).toBe("customer");
  expect(entry.meta).toMatchObject({
    provider: "sslcommerz",
    amountPoisha: 125_050,
  });
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  await Promise.all([
    CollectionRequestModel.init(),
    NotificationModel.init(),
    PaymentModel.init(),
  ]);
});

beforeEach(async () => {
  await cleanAll();
  providerConfigured = true;
  createCheckoutMock.mockReset();
  createCheckoutMock.mockImplementation(async (input) => ({
    providerSessionId: `sess-${input.tranId}`,
    checkoutUrl: `${GATEWAY_URL_PREFIX}${input.tranId}`,
  }));
  verifyCallbackMock.mockReset();
  verifyCallbackMock.mockImplementation(async () =>
    makeOutcome({ outcome: "UNVERIFIED" }),
  );
  queryAttemptMock.mockReset();
  queryAttemptMock.mockImplementation(async () =>
    makeOutcome({ outcome: "UNVERIFIED" }),
  );
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("payment access control", () => {
  it("requires a complete customer session on every payment route and disables caching", async () => {
    const admin = await createUser("admin");
    const operator = await createUser("operator");
    const customer = await createUser("customer");
    const { id: requestId } = await insertRequest(customer);
    const paymentId = new ObjectId().toString();

    const routes: Array<["get" | "post", string, Record<string, unknown>?]> = [
      ["post", `/api/customer/requests/${requestId}/pay`],
      ["post", `/api/customer/requests/${new ObjectId().toString()}/pay`],
      ["get", "/api/customer/payments"],
      ["get", `/api/customer/payments/${paymentId}`],
    ];

    for (const [method, path, body] of routes) {
      const unauthenticated = await authed(method, path).send(body ?? {});
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.body.error.code).toBe("UNAUTHENTICATED");
      expect(unauthenticated.headers["cache-control"]).toBe("no-store");

      for (const staff of [admin, operator]) {
        const forbidden = await authed(method, path, staff.cookie).send(
          body ?? {},
        );
        expect(forbidden.status).toBe(403);
        expect(forbidden.body.error.code).toBe("FORBIDDEN");
        expect(forbidden.headers["cache-control"]).toBe("no-store");
      }
    }

    expect(createCheckoutMock).not.toHaveBeenCalled();
  });

  it("rejects customers with an incomplete profile", async () => {
    const customer = await createUser("customer");
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(customer.userId) }, { $set: { phone: "" } });
    const { id: requestId } = await insertRequest(customer);

    const pay = await payNow(customer, requestId);
    expect(pay.status).toBe(403);
    expect(pay.body.error.code).toBe("PROFILE_INCOMPLETE");

    const list = await authed("get", "/api/customer/payments", customer.cookie);
    expect(list.status).toBe(403);
    expect(list.body.error.code).toBe("PROFILE_INCOMPLETE");
  });
});

describe("POST /api/customer/requests/:id/pay", () => {
  it("returns 404 for unknown, malformed and foreign request ids", async () => {
    const owner = await createUser("customer");
    const stranger = await createUser("customer");
    const { id: requestId } = await insertRequest(owner);

    for (const id of [new ObjectId().toString(), "not-an-id", "123"]) {
      const res = await payNow(owner, id);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("REQUEST_NOT_FOUND");
    }

    const foreign = await payNow(stranger, requestId);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe("REQUEST_NOT_FOUND");
    expect(createCheckoutMock).not.toHaveBeenCalled();
    expect(await allPayments(requestId)).toHaveLength(0);
  });

  it("refuses requests that are not awaiting payment or have no payable fee", async () => {
    const customer = await createUser("customer");
    const cases: Array<[Record<string, unknown>, string, number]> = [
      [{ status: "REQUESTED" }, "REQUEST_NOT_PAYABLE", 409],
      [{ status: "SCHEDULED" }, "REQUEST_NOT_PAYABLE", 409],
      [{ status: "COLLECTED" }, "REQUEST_NOT_PAYABLE", 409],
      [{ status: "CANCELLED" }, "REQUEST_NOT_PAYABLE", 409],
      [{ status: "COMPLETED" }, "REQUEST_NOT_PAYABLE", 409],
      [
        { status: "PAID", paymentStatus: "PAID", paidAt: new Date() },
        "PAYMENT_ALREADY_PAID",
        409,
      ],
      [
        { status: "COMPLETED", paymentStatus: "PAID", paidAt: new Date() },
        "PAYMENT_ALREADY_PAID",
        409,
      ],
      [{ status: "AWAITING_PAYMENT", finalFeePoisha: null }, "REQUEST_NOT_PAYABLE", 409],
      [{ status: "AWAITING_PAYMENT", finalFeePoisha: 0 }, "REQUEST_NOT_PAYABLE", 409],
    ];

    for (const [overrides, code, status] of cases) {
      const { id } = await insertRequest(customer, overrides);
      const res = await payNow(customer, id);
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
    }
    expect(createCheckoutMock).not.toHaveBeenCalled();
  });

  it("rejects any client-supplied amount, currency, status or fee fields", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);

    for (const body of [
      { amountPoisha: 1 },
      { amount: 1 },
      { total_amount: "1.00" },
      { currency: "USD" },
      { status: "SUCCESS" },
      { finalFeePoisha: 1 },
      { tranId: "BS-FORGED-0001" },
    ]) {
      const res = await payNow(customer, id, body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }

    expect(createCheckoutMock).not.toHaveBeenCalled();
    expect(await allPayments(id)).toHaveLength(0);
  });

  it("creates a sandbox checkout using the server-stored final fee and BDT", async () => {
    const customer = await createUser("customer");
    const { id, requestNumber } = await insertRequest(customer);

    const res = await payNow(customer, id);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expect(Object.keys(data).sort()).toEqual(PAYMENT_CHECKOUT_KEYS);
    expect(data).toMatchObject({
      requestId: id,
      requestNumber,
      amountPoisha: 125_050,
      currency: "BDT",
      provider: "sslcommerz",
      providerLabel: "SSLCommerz",
      status: "PENDING",
      reused: false,
    });
    expect(data.tranId).toMatch(/^BS[A-Z0-9]{8,40}$/);
    expect(data.checkoutUrl).toBe(`${GATEWAY_URL_PREFIX}${data.tranId}`);

    expect(createCheckoutMock).toHaveBeenCalledTimes(1);
    const input = createCheckoutMock.mock.calls[0]![0];
    expect(input).toMatchObject({
      attemptId: data.id,
      tranId: data.tranId,
      amountPoisha: 125_050,
      currency: "BDT",
      requestNumber,
      customer: { name: customer.name, email: customer.email, phone: "01712345678" },
      addressLine: "House 12, Road 5, Dhanmondi",
      city: "Dhaka",
      successUrl: `${env.serverPublicUrl}/api/payments/sslcommerz/success`,
      failUrl: `${env.serverPublicUrl}/api/payments/sslcommerz/fail`,
      cancelUrl: `${env.serverPublicUrl}/api/payments/sslcommerz/cancel`,
      ipnUrl: `${env.serverPublicUrl}/api/payments/sslcommerz/ipn`,
    });

    const attempts = await allPayments(id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      tranId: data.tranId,
      amountPoisha: 125_050,
      currency: "BDT",
      status: "PENDING",
      checkoutUrl: data.checkoutUrl,
      providerSessionId: `sess-${data.tranId}`,
      provider: "sslcommerz",
      requestNumber,
    });
    expect(attempts[0]!.activeKey).toEqual(new ObjectId(id));
    const timeline = attempts[0]!.timeline as Array<{ type: string }>;
    expect(timeline.map((entry) => entry.type)).toEqual([
      "CREATED",
      "CHECKOUT_OPENED",
    ]);

    const requestDoc = await dbRequest(id);
    expect(requestDoc).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
      paidAt: null,
    });
  });

  it("resumes the same pending checkout instead of opening a second attempt", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const first = await openCheckout(customer, id);

    const second = await payNow(customer, id);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({
      id: first.id,
      tranId: first.tranId,
      checkoutUrl: first.checkoutUrl,
      reused: true,
    });
    expect(createCheckoutMock).toHaveBeenCalledTimes(1);
    expect(await allPayments(id)).toHaveLength(1);
  });

  it("serializes concurrent Pay Now clicks into one open attempt", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);

    const responses = await Promise.all(
      Array.from({ length: 4 }, () => payNow(customer, id)),
    );
    const statuses = responses.map((res) => res.status).sort();
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(
      true,
    );
    expect(statuses).toContain(200);

    const attempts = await allPayments(id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("PENDING");
    expect(createCheckoutMock.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("returns 503 without creating an attempt when the provider is not configured", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    providerConfigured = false;

    const res = await payNow(customer, id);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("PAYMENT_NOT_CONFIGURED");
    expect(createCheckoutMock).not.toHaveBeenCalled();
    expect(await allPayments(id)).toHaveLength(0);
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "UNPAID",
    });
  });

  it("closes the reserved attempt on gateway failure and allows a clean retry", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);

    createCheckoutMock.mockRejectedValueOnce(
      new Error("socket hang up"),
    );
    const failed = await payNow(customer, id);
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe("PAYMENT_PROVIDER_ERROR");

    const afterFailure = await allPayments(id);
    expect(afterFailure).toHaveLength(1);
    expect(afterFailure[0]).toMatchObject({
      status: "FAILED",
      failureCode: "CHECKOUT_CREATE_FAILED",
      checkoutUrl: null,
    });
    expect(afterFailure[0]!.activeKey).toBeFalsy();
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "FAILED",
      paidAt: null,
    });

    const retried = await openCheckout(customer, id);
    expect(retried.id).not.toBe(afterFailure[0]!._id!.toString());
    expect(retried.tranId).not.toBe(afterFailure[0]!.tranId);
    expect(retried.reused).toBe(false);
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
    });
    const attempts = await allPayments(id);
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([
      "FAILED",
      "PENDING",
    ]);
  });

  it("keeps an in-flight attempt locked and recovers a stale reservation", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const first = await openCheckout(customer, id);

    // Simulate a reservation whose gateway call has not finished yet.
    await db.collection("payments").updateOne(
      { _id: new ObjectId(first.id) },
      { $set: { checkoutUrl: null, createdAt: new Date() } },
    );
    const inFlight = await payNow(customer, id);
    expect(inFlight.status).toBe(409);
    expect(inFlight.body.error.code).toBe("PAYMENT_IN_PROGRESS");
    expect(createCheckoutMock).toHaveBeenCalledTimes(1);

    // A stale reservation (no checkout URL for over 2 minutes) is closed.
    await db.collection("payments").updateOne(
      { _id: new ObjectId(first.id) },
      {
        $set: {
          checkoutUrl: null,
          createdAt: new Date(Date.now() - 3 * 60_000),
        },
      },
    );
    const recovered = await openCheckout(customer, id);
    expect(recovered.id).not.toBe(first.id);
    expect(recovered.reused).toBe(false);
    const old = await dbPayment(first.id);
    expect(old).toMatchObject({
      status: "FAILED",
      failureCode: "CHECKOUT_CREATE_STALE",
    });
    expect(old!.activeKey).toBeFalsy();
    expect(createCheckoutMock).toHaveBeenCalledTimes(2);
  });

  it("reconciles an expired checkout with the provider before creating a new attempt", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const first = await openCheckout(customer, id);
    const old = new Date(Date.now() - 31 * 60_000);
    await db
      .collection("payments")
      .updateOne({ _id: new ObjectId(first.id) }, { $set: { createdAt: old } });

    // Provider still considers the old checkout open: reuse it.
    queryAttemptMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "PENDING",
        tranId: first.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        providerStatus: "PENDING",
      }),
    );
    const stillOpen = await payNow(customer, id);
    expect(stillOpen.status).toBe(200);
    expect(stillOpen.body.data).toMatchObject({ id: first.id, reused: true });
    expect(createCheckoutMock).toHaveBeenCalledTimes(1);

    // Provider reports the old checkout expired: close it and open a new one.
    queryAttemptMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "FAILED",
        tranId: first.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        providerStatus: "EXPIRED",
        failureCode: "PAYMENT_EXPIRED",
      }),
    );
    const second = await openCheckout(customer, id);
    expect(second.id).not.toBe(first.id);
    expect(second.tranId).not.toBe(first.tranId);
    expect(second.reused).toBe(false);
    expect(await dbPayment(first.id)).toMatchObject({
      status: "FAILED",
      failureCode: "PAYMENT_EXPIRED",
    });
    expect(createCheckoutMock).toHaveBeenCalledTimes(2);
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
    });
  });

  it("reconciles a provider-confirmed success from an old checkout and refuses another payment", async () => {
    const customer = await createUser("customer");
    const { id, requestNumber } = await insertRequest(customer);
    const first = await openCheckout(customer, id);
    await db
      .collection("payments")
      .updateOne(
        { _id: new ObjectId(first.id) },
        { $set: { createdAt: new Date(Date.now() - 31 * 60_000) } },
      );
    queryAttemptMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: first.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );

    const res = await payNow(customer, id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PAYMENT_ALREADY_PAID");
    expect(createCheckoutMock).toHaveBeenCalledTimes(1);

    const attempt = await dbPayment(first.id);
    expect(attempt).toMatchObject({ status: "SUCCESS", failureCode: null });
    expect(attempt!.verifiedAt).toBeInstanceOf(Date);
    expectPaid((await dbRequest(id))!, 1);

    const notifications = await paymentNotifications(id);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      type: "PAYMENT_COMPLETED",
      link: `/dashboard/requests/${id}`,
    });
    expect(String(notifications[0]!.body)).toContain("৳ 1,250.50");
    expect(String(notifications[0]!.body)).toContain(requestNumber);
  });
});

describe("SSLCommerz callbacks and server-side verification", () => {
  it("redirects browser returns to the result page without trusting query or form fields", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);

    const getRes = await request(app)
      .get("/api/payments/sslcommerz/success")
      .query({
        tran_id: attempt.tranId,
        status: "VALID",
        amount: "125050.00",
        currency: "BDT",
      });
    expect(getRes.status).toBe(302);
    expect(getRes.headers.location).toBe(
      `${env.clientUrl}/dashboard/payments/result?paymentId=${attempt.id}`,
    );
    expect(getRes.headers["cache-control"]).toBe("no-store");

    const postRes = await returnCallback("success", {
      tran_id: attempt.tranId,
      status: "VALID",
      amount: "125050",
      currency: "BDT",
      val_id: "UNVERIFIED-VAL",
    });
    expect(postRes.status).toBe(302);
    expect(postRes.headers.location).toBe(
      `${env.clientUrl}/dashboard/payments/result?paymentId=${attempt.id}`,
    );

    // Verified outcome is UNVERIFIED (fake provider default): nothing changes.
    expect(await dbPayment(attempt.id)).toMatchObject({ status: "PENDING" });
    const requestDoc = await dbRequest(id);
    expect(requestDoc).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
      paidAt: null,
    });
    expect(
      (requestDoc!.timeline as Array<{ type: string }>).some(
        (entry) => entry.type === "PAYMENT_COMPLETED",
      ),
    ).toBe(false);
    expect(await paymentNotifications(id)).toHaveLength(0);
    expect(verifyCallbackMock).toHaveBeenCalledTimes(2);
  });

  it("redirects unknown or malformed return requests to the result page without a payment id", async () => {
    for (const tranId of ["BS-UNKNOWN-00000001", "bad id!", ""]) {
      const res = await returnCallback("fail", {
        tran_id: tranId,
        status: "FAILED",
      });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(
        `${env.clientUrl}/dashboard/payments/result`,
      );
    }
    expect(verifyCallbackMock).not.toHaveBeenCalled();
  });

  it("still redirects to the result page when verification is temporarily unavailable", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockRejectedValueOnce(
      new PaymentProviderUnavailableError("validator down", true),
    );

    const res = await returnCallback("success", {
      tran_id: attempt.tranId,
      val_id: "VAL-1",
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `${env.clientUrl}/dashboard/payments/result?paymentId=${attempt.id}`,
    );
    expect(await dbPayment(attempt.id)).toMatchObject({ status: "PENDING" });
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
    });
  });

  it("marks an attempt and its request paid only after verified success, then notifies once", async () => {
    const customer = await createUser("customer");
    const admin = await createUser("admin");
    const { id, requestNumber } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        providerMethod: "BKASH",
        validationId: "VAL-SUCCESS-1",
        providerBankTranId: "BANK-SUCCESS-1",
      }),
    );

    const res = await ipn({
      tran_id: attempt.tranId,
      val_id: "VAL-SUCCESS-1",
      status: "VALID",
      amount: "1250.50",
      currency: "BDT",
      card_type: "BKASH",
      card_no: "4111111111111111",
      value1: "UNTRUSTED_EXTRA_VALUE_SENTINEL",
    });
    expect(res.status).toBe(200);
    expect(res.text).toBe("OK");
    expect(res.headers["cache-control"]).toBe("no-store");

    expect(verifyCallbackMock).toHaveBeenCalledTimes(1);
    const verifyInput = verifyCallbackMock.mock.calls[0]![0];
    expect(verifyInput.hint).toBe("ipn");
    expect(verifyInput.payload).toEqual({
      tran_id: attempt.tranId,
      val_id: "VAL-SUCCESS-1",
      status: "VALID",
      amount: "1250.50",
      currency: "BDT",
      card_type: "BKASH",
    });

    const stored = await dbPayment(attempt.id);
    expect(stored).toMatchObject({
      status: "SUCCESS",
      providerStatus: "VALID",
      providerValidationId: "VAL-SUCCESS-1",
      providerBankTranId: "BANK-SUCCESS-1",
      providerMethod: "BKASH",
      failureCode: null,
      reviewReason: null,
    });
    expect(stored!.verifiedAt).toBeInstanceOf(Date);
    expect(stored!.activeKey).toBeFalsy();
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("4111111111111111");
    expect(serialized).not.toContain("UNTRUSTED_EXTRA_VALUE_SENTINEL");
    expect(serialized).not.toContain("value1");

    expectPaid((await dbRequest(id))!, 1);
    const timeline = (await dbRequest(id))!.timeline as Array<
      Record<string, unknown>
    >;
    const entry = timeline.find((item) => item.type === "PAYMENT_COMPLETED")!;
    expect(entry.meta).toMatchObject({
      paymentId: attempt.id,
      tranId: attempt.tranId,
      provider: "sslcommerz",
      amountPoisha: 125_050,
    });

    const notifications = await paymentNotifications(id);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      user: new ObjectId(customer.userId),
      type: "PAYMENT_COMPLETED",
      title: "Payment completed",
      link: `/dashboard/requests/${id}`,
      dedupeKey: `PAYMENT_COMPLETED:${id}:${customer.userId}`,
      readAt: null,
    });
    expect(String(notifications[0]!.body)).toBe(
      `We received your payment of ৳ 1,250.50 for ${requestNumber}. Thank you!`,
    );
    // Only the customer is notified; staff never receive this event.
    expect(await notificationsForRequest(id)).toHaveLength(1);
    expect(admin.userId).not.toBe(customer.userId);
  });

  it("converges duplicate success deliveries with one success and one notification", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValue(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );

    const first = await ipn({
      tran_id: attempt.tranId,
      val_id: "VAL-1",
      status: "VALID",
    });
    expect(first.status).toBe(200);
    const paidAt = (await dbRequest(id))!.paidAt;
    expect(paidAt).toBeInstanceOf(Date);

    const duplicate = await ipn({
      tran_id: attempt.tranId,
      val_id: "VAL-1",
      status: "VALID",
    });
    expect(duplicate.status).toBe(200);
    expect(duplicate.text).toBe("OK");

    const duplicateReturn = await returnCallback("success", {
      tran_id: attempt.tranId,
      val_id: "VAL-1",
      status: "VALID",
    });
    expect(duplicateReturn.status).toBe(302);

    const attempts = await allPayments(id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ status: "SUCCESS" });
    const requestDoc = await dbRequest(id);
    expectPaid(requestDoc!, 1);
    expect(requestDoc!.paidAt).toEqual(paidAt);
    expect(await paymentNotifications(id)).toHaveLength(1);
    expect((await allPayments(id)).length).toBe(1);
  });

  it("ignores refund-style outcomes and never marks paid or silently refunds", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "UNVERIFIED",
        tranId: attempt.tranId,
        providerStatus: "REFUNDED",
        failureCode: null,
      }),
    );

    const res = await ipn({ tran_id: attempt.tranId, status: "REFUNDED" });
    expect(res.status).toBe(200);
    expect(res.text).toBe("OK");

    const stored = await dbPayment(attempt.id);
    expect(stored).toMatchObject({
      status: "PENDING",
      failureCode: null,
      reviewReason: null,
    });
    const requestDoc = await dbRequest(id);
    expect(requestDoc!.status).toBe("AWAITING_PAYMENT");
    expect(requestDoc!.paymentStatus).not.toBe("PAID");
    expect(requestDoc!.paidAt).toBeNull();
    expect(await paymentNotifications(id)).toHaveLength(0);
    expect(await allPayments(id)).toHaveLength(1);
  });

  it("handles parallel success callbacks with exactly one success winner", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockImplementation(async () =>
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        ipn({ tran_id: attempt.tranId, val_id: "VAL-PARALLEL", status: "VALID" }),
      ),
    );
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.text).toBe("OK");
    }

    const attempts = await allPayments(id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ status: "SUCCESS" });
    expectPaid((await dbRequest(id))!, 1);
    expect(await paymentNotifications(id)).toHaveLength(1);
  });

  it("flags amount mismatches for review and never marks the request paid", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 100,
        currency: "BDT",
      }),
    );

    const res = await ipn({
      tran_id: attempt.tranId,
      val_id: "VAL-LOW",
      status: "VALID",
      amount: "1.00",
    });
    expect(res.status).toBe(200);

    const stored = await dbPayment(attempt.id);
    expect(stored).toMatchObject({
      status: "NEEDS_REVIEW",
      reviewReason: "AMOUNT_MISMATCH",
      failureCode: null,
    });
    expect(stored!.activeKey).toBeFalsy();
    expect(stored!.verifiedAt).toBeInstanceOf(Date);
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "FAILED",
      paidAt: null,
    });
    expect(await paymentNotifications(id)).toHaveLength(0);
    // Another unverified callback never marks the flagged attempt paid.
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    const retry = await ipn({ tran_id: attempt.tranId, val_id: "VAL-2" });
    expect(retry.status).toBe(200);
    expect((await dbPayment(attempt.id))!.status).toBe("NEEDS_REVIEW");
    expect((await dbRequest(id))!.status).toBe("AWAITING_PAYMENT");

    // New payments stay blocked while any attempt needs review.
    const pay = await payNow(customer, id);
    expect(pay.status).toBe(409);
    expect(pay.body.error.code).toBe("PAYMENT_UNDER_REVIEW");
    expect(createCheckoutMock).toHaveBeenCalledTimes(1);
  });

  it("flags currency, transaction and duplicate-success mismatches for review", async () => {
    const customer = await createUser("customer");
    const cases: Array<[OutcomeOverrides, string]> = [
      [
        { outcome: "SUCCESS", currency: "USD", amountPoisha: 125_050 },
        "CURRENCY_MISMATCH",
      ],
      [
        {
          outcome: "SUCCESS",
          tranId: "BSOTHERATTEMPT0001",
          amountPoisha: 125_050,
          currency: "BDT",
        },
        "TRANSACTION_MISMATCH",
      ],
      [
        {
          outcome: "SUCCESS",
          tranId: null,
          amountPoisha: 125_050,
          currency: "BDT",
        },
        "TRANSACTION_MISMATCH",
      ],
    ];

    for (const [override, reason] of cases) {
      const { id } = await insertRequest(customer);
      const attempt = await openCheckout(customer, id);
      verifyCallbackMock.mockResolvedValueOnce(
        makeOutcome({
          tranId: attempt.tranId,
          ...override,
        }),
      );
      const res = await ipn({ tran_id: attempt.tranId, val_id: "VAL-MISMATCH" });
      expect(res.status).toBe(200);
      expect(await dbPayment(attempt.id)).toMatchObject({
        status: "NEEDS_REVIEW",
        reviewReason: reason,
      });
      expect(await dbRequest(id)).toMatchObject({
        status: "AWAITING_PAYMENT",
        paymentStatus: "FAILED",
        paidAt: null,
      });
    }
    expect(
      await db.collection("notifications").countDocuments({
        type: "PAYMENT_COMPLETED",
      }),
    ).toBe(0);
  });

  it("rejects a second successful payment for the same request via the unique index", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const first = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValue(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: first.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    expect((await ipn({ tran_id: first.tranId, val_id: "VAL-1" })).status).toBe(200);
    expect((await dbRequest(id))!.status).toBe("PAID");

    // Simulate a stray second pending attempt that somehow bypassed Pay Now.
    const secondId = new ObjectId();
    const secondTran = "BSSECONDSTRAY00001";
    await db.collection("payments").insertOne({
      _id: secondId,
      request: new ObjectId(id),
      customer: new ObjectId(customer.userId),
      requestNumber: (await dbRequest(id))!.requestNumber,
      provider: "sslcommerz",
      tranId: secondTran,
      providerSessionId: null,
      checkoutUrl: null,
      amountPoisha: 125_050,
      currency: "BDT",
      status: "PENDING",
      activeKey: new ObjectId(id),
      verifiedAt: null,
      providerStatus: null,
      providerValidationId: null,
      providerBankTranId: null,
      providerMethod: null,
      failureCode: null,
      reviewReason: null,
      timeline: [{ type: "CREATED", at: new Date(), message: "stray" }],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: secondTran,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    const res = await ipn({ tran_id: secondTran, val_id: "VAL-STRAY" });
    expect(res.status).toBe(200);

    expect(await dbPayment(secondId.toString())).toMatchObject({
      status: "NEEDS_REVIEW",
      reviewReason: "DUPLICATE_SUCCESS_PAYMENT",
    });
    const attemptStatuses = (await allPayments(id)).map((a) => a.status).sort();
    expect(attemptStatuses).toEqual(["NEEDS_REVIEW", "SUCCESS"]);
    expectPaid((await dbRequest(id))!, 1);
    expect(await paymentNotifications(id)).toHaveLength(1);
  });

  it("records verified failure without marking paid and flags a late success", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const failedAttempt = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "FAILED",
        tranId: failedAttempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        providerStatus: "FAILED",
        failureCode: "PAYMENT_FAILED",
      }),
    );
    const failedRes = await ipn({
      tran_id: failedAttempt.tranId,
      status: "FAILED",
    });
    expect(failedRes.status).toBe(200);
    expect(await dbPayment(failedAttempt.id)).toMatchObject({
      status: "FAILED",
      failureCode: "PAYMENT_FAILED",
      verifiedAt: expect.any(Date) as unknown,
    });
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "FAILED",
      paidAt: null,
    });
    expect(await paymentNotifications(id)).toHaveLength(0);

    // A late success for the failed attempt is flagged, never paid.
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: failedAttempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    const late = await ipn({
      tran_id: failedAttempt.tranId,
      val_id: "VAL-LATE",
    });
    expect(late.status).toBe(200);
    expect(await dbPayment(failedAttempt.id)).toMatchObject({
      status: "NEEDS_REVIEW",
      reviewReason: "LATE_SUCCESS_AFTER_FAILED",
    });
    expect((await dbRequest(id))!.status).toBe("AWAITING_PAYMENT");
    expect(await paymentNotifications(id)).toHaveLength(0);
  });

  it("supports retrying after a verified cancellation and then paying with a new attempt", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const cancelledAttempt = await openCheckout(customer, id);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "CANCELLED",
        tranId: cancelledAttempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        providerStatus: "CANCELLED",
        failureCode: "PAYMENT_CANCELLED",
      }),
    );
    const cancelReturn = await returnCallback("cancel", {
      tran_id: cancelledAttempt.tranId,
      status: "CANCELLED",
    });
    expect(cancelReturn.status).toBe(302);
    expect(cancelReturn.headers.location).toBe(
      `${env.clientUrl}/dashboard/payments/result?paymentId=${cancelledAttempt.id}`,
    );
    expect(await dbPayment(cancelledAttempt.id)).toMatchObject({
      status: "CANCELLED",
      failureCode: null,
    });
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "FAILED",
      paidAt: null,
    });

    const second = await openCheckout(customer, id);
    expect(second.id).not.toBe(cancelledAttempt.id);
    expect(second.tranId).not.toBe(cancelledAttempt.tranId);
    expect(second.reused).toBe(false);
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
    });

    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: second.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    const paid = await ipn({ tran_id: second.tranId, val_id: "VAL-SECOND" });
    expect(paid.status).toBe(200);
    expect(await dbPayment(cancelledAttempt.id)).toMatchObject({
      status: "CANCELLED",
    });
    expect(await dbPayment(second.id)).toMatchObject({ status: "SUCCESS" });
    expectPaid((await dbRequest(id))!, 1);
    const notifications = await paymentNotifications(id);
    expect(notifications).toHaveLength(1);
    expect((await allPayments(id)).filter((a) => a.status === "SUCCESS")).toHaveLength(
      1,
    );

    // A late success for the earlier attempt after a later success paid the
    // request must not create a second success or notification.
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: cancelledAttempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    const late = await ipn({
      tran_id: cancelledAttempt.tranId,
      val_id: "VAL-LATE-OLD",
    });
    expect(late.status).toBe(200);
    expect(await dbPayment(cancelledAttempt.id)).toMatchObject({
      status: "NEEDS_REVIEW",
      reviewReason: "LATE_SUCCESS_AFTER_CANCELLED",
    });
    expect((await dbRequest(id))!.status).toBe("PAID");
    expect(await paymentNotifications(id)).toHaveLength(1);
    expect((await allPayments(id)).filter((a) => a.status === "SUCCESS")).toHaveLength(
      1,
    );
  });

  it("flags a verified success when the request is no longer awaiting payment", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    await db.collection("collectionrequests").updateOne(
      { _id: new ObjectId(id) },
      { $set: { status: "CANCELLED" } },
    );
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );

    const res = await ipn({ tran_id: attempt.tranId, val_id: "VAL-CLOSED" });
    expect(res.status).toBe(200);
    expect(await dbPayment(attempt.id)).toMatchObject({
      status: "NEEDS_REVIEW",
      reviewReason: "REQUEST_NOT_PAYABLE",
    });
    expect(await dbRequest(id)).toMatchObject({
      status: "CANCELLED",
      paidAt: null,
    });
    expect((await dbRequest(id))!.paymentStatus).not.toBe("PAID");
    expect(await paymentNotifications(id)).toHaveLength(0);
  });

  it("asks the gateway to retry when IPN verification is unavailable", async () => {
    const customer = await createUser("customer");
    const { id } = await insertRequest(customer);
    const attempt = await openCheckout(customer, id);
    verifyCallbackMock.mockRejectedValueOnce(
      new PaymentProviderUnavailableError("validator timeout", true),
    );

    const res = await ipn({
      tran_id: attempt.tranId,
      val_id: "VAL-DOWN",
      status: "VALID",
    });
    expect(res.status).toBe(503);
    expect(res.text).toBe("RETRY");
    expect(await dbPayment(attempt.id)).toMatchObject({ status: "PENDING" });
    expect(await dbRequest(id)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
    });
    expect(await paymentNotifications(id)).toHaveLength(0);

    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: attempt.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
      }),
    );
    const retried = await ipn({
      tran_id: attempt.tranId,
      val_id: "VAL-DOWN",
      status: "VALID",
    });
    expect(retried.status).toBe(200);
    expect(retried.text).toBe("OK");
    expect(await dbPayment(attempt.id)).toMatchObject({ status: "SUCCESS" });
    expectPaid((await dbRequest(id))!, 1);
  });

  it("acknowledges IPN deliveries for missing or unknown transactions without verifying", async () => {
    const payloads: Array<Record<string, string>> = [
      {},
      { tran_id: "BSUNKNOWNATTEMPT0001" },
      { tran_id: "bad id!" },
    ];
    for (const payload of payloads) {
      const res = await ipn(payload);
      expect(res.status).toBe(200);
      expect(res.text).toBe("OK");
    }
    expect(verifyCallbackMock).not.toHaveBeenCalled();
  });
});

describe("customer payment history", () => {
  it("lists and shows only own payment attempts without checkout secrets or raw payloads", async () => {
    const owner = await createUser("customer");
    const stranger = await createUser("customer");
    const { id: requestId, requestNumber } = await insertRequest(owner);
    const first = await openCheckout(owner, requestId);

    // Make the first attempt fail so a second attempt can be created.
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "FAILED",
        tranId: first.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        failureCode: "PAYMENT_FAILED",
      }),
    );
    expect((await ipn({ tran_id: first.tranId, val_id: "VAL-FAIL" })).status).toBe(200);
    const second = await openCheckout(owner, requestId);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "SUCCESS",
        tranId: second.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        providerMethod: "VISA",
      }),
    );
    expect((await ipn({ tran_id: second.tranId, val_id: "VAL-OK" })).status).toBe(200);

    const list = await authed("get", "/api/customer/payments", owner.cookie);
    expect(list.status).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body.meta).toEqual({ page: 1, limit: 10, total: 2, pages: 1 });
    expect(list.body.data).toHaveLength(2);
    const byId = new Map<string, LooseDoc>(
      (list.body.data as LooseDoc[]).map((item) => [String(item.id), item]),
    );
    expect(Object.keys(byId.get(second.id)!).sort()).toEqual(
      [...PAYMENT_SUMMARY_KEYS].sort(),
    );
    expect(byId.get(first.id)).toMatchObject({
      requestId,
      requestNumber,
      amountPoisha: 125_050,
      currency: "BDT",
      provider: "sslcommerz",
      providerLabel: "SSLCommerz",
      status: "FAILED",
      failureCode: "PAYMENT_FAILED",
      tranId: first.tranId,
    });
    expect(byId.get(second.id)).toMatchObject({
      status: "SUCCESS",
      method: "VISA",
      failureCode: null,
    });
    const listJson = JSON.stringify(list.body);
    expect(listJson).not.toContain("checkoutUrl");
    expect(listJson).not.toContain("providerSessionId");
    expect(listJson).not.toContain("sandbox.sslcommerz.com/EasyCheckOut");

    const detail = await authed(
      "get",
      `/api/customer/payments/${second.id}`,
      owner.cookie,
    );
    expect(detail.status).toBe(200);
    expect(Object.keys(detail.body.data).sort()).toEqual(PAYMENT_DETAIL_KEYS);
    expect(detail.body.data).toMatchObject({
      id: second.id,
      status: "SUCCESS",
      reviewReason: null,
    });
    const detailJson = JSON.stringify(detail.body);
    expect(detailJson).not.toContain("checkoutUrl");
    expect(detailJson).not.toContain("providerSessionId");
    expect(
      (detail.body.data.timeline as Array<{ type: string }>).map((e) => e.type),
    ).toEqual(["CREATED", "CHECKOUT_OPENED", "SUCCESS"]);
    for (const entry of detail.body.data.timeline as Array<{
      type: string;
      at: string;
    }>) {
      expect(entry.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }

    // Foreign and malformed ids all look like 404.
    for (const id of [second.id, new ObjectId().toString(), "nope"]) {
      const foreign = await authed(
        "get",
        `/api/customer/payments/${id}`,
        stranger.cookie,
      );
      expect(foreign.status).toBe(404);
      expect(foreign.body.error.code).toBe("PAYMENT_NOT_FOUND");
    }
    const strangerList = await authed(
      "get",
      "/api/customer/payments",
      stranger.cookie,
    );
    expect(strangerList.status).toBe(200);
    expect(strangerList.body.data).toEqual([]);
    expect(strangerList.body.meta.total).toBe(0);
  });

  it("filters payment history by status, search and pagination", async () => {
    const customer = await createUser("customer");
    const firstRequest = await insertRequest(customer);
    const first = await openCheckout(customer, firstRequest.id);
    verifyCallbackMock.mockResolvedValueOnce(
      makeOutcome({
        outcome: "FAILED",
        tranId: first.tranId,
        amountPoisha: 125_050,
        currency: "BDT",
        failureCode: "PAYMENT_FAILED",
      }),
    );
    expect((await ipn({ tran_id: first.tranId, val_id: "VAL-F" })).status).toBe(200);

    const secondRequest = await insertRequest(customer);
    const second = await openCheckout(customer, secondRequest.id);

    const failed = await authed(
      "get",
      "/api/customer/payments?status=FAILED",
      customer.cookie,
    );
    expect(failed.status).toBe(200);
    expect(failed.body.data.map((item: { id: string }) => item.id)).toEqual([
      first.id,
    ]);

    const pending = await authed(
      "get",
      "/api/customer/payments?status=PENDING",
      customer.cookie,
    );
    expect(pending.status).toBe(200);
    expect(pending.body.data.map((item: { id: string }) => item.id)).toEqual([
      second.id,
    ]);

    const byRequestNumber = await authed(
      "get",
      `/api/customer/payments?q=${encodeURIComponent(secondRequest.requestNumber)}`,
      customer.cookie,
    );
    expect(byRequestNumber.status).toBe(200);
    expect(byRequestNumber.body.data.map((item: { id: string }) => item.id)).toEqual([
      second.id,
    ]);

    const byTranId = await authed(
      "get",
      `/api/customer/payments?q=${encodeURIComponent(first.tranId)}`,
      customer.cookie,
    );
    expect(byTranId.status).toBe(200);
    expect(byTranId.body.data.map((item: { id: string }) => item.id)).toEqual([
      first.id,
    ]);

    const page = await authed(
      "get",
      "/api/customer/payments?limit=1&page=2&sortBy=createdAt&sortOrder=asc",
      customer.cookie,
    );
    expect(page.status).toBe(200);
    expect(page.body.meta).toEqual({ page: 2, limit: 1, total: 2, pages: 2 });
    expect(page.body.data).toHaveLength(1);
    expect(page.body.data[0].id).toBe(second.id);
  });

  it("validates payment history query parameters strictly", async () => {
    const customer = await createUser("customer");
    for (const query of [
      "status=PAID",
      "status=success",
      "limit=0",
      "limit=51",
      "page=0",
      "sortBy=tranId",
      "sortOrder=sideways",
      "unexpected=1",
    ]) {
      const res = await authed(
        "get",
        `/api/customer/payments?${query}`,
        customer.cookie,
      );
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
  });
});
