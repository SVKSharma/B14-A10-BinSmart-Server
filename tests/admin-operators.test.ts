import request from "supertest";
import { bearerFromSessionCookie } from "./helpers/auth.js";
import { ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetAuthRuntime } from "../src/config/auth.js";
import {
  connectDatabase,
  disconnectDatabase,
  getDatabase,
} from "../src/config/database.js";
import { env } from "../src/config/env.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 20_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S15_SECRET_PASSWORD_7K2M";
const TEMP_PASSWORD = "TempPass123";

let db: Db;
let emailCounter = 0;
let operatorCounter = 0;
let uploadCounter = 0;
let requestCounter = 0;

function nextEmail(prefix = "s15user"): string {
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

async function createUser(role: Role = "admin", overrides: Record<string, unknown> = {}) {
  const email = String(overrides.email ?? nextEmail()).toLowerCase();
  const body = {
    name: "Operator Admin",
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
  return { cookie: auth, userId, email };
}

function signIn(email: string, password: string) {
  return request(app)
    .post("/api/auth/sign-in/email")
    .set("Origin", ORIGIN)
    .send({ email, password });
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

function operatorBody(overrides: Record<string, unknown> = {}) {
  operatorCounter += 1;
  return {
    name: `Operator ${operatorCounter}`,
    email: `operator${operatorCounter}@example.com`,
    phone: "01712345678",
    temporaryPassword: TEMP_PASSWORD,
    ...overrides,
  };
}

async function createOperator(
  adminCookie: string,
  overrides: Record<string, unknown> = {},
) {
  const body = operatorBody(overrides);
  const res = await authed("post", "/api/admin/operators", adminCookie).send(body);
  expect(res.status).toBe(201);
  return {
    operator: res.body.data as Record<string, unknown> & {
      id: string;
      email: string;
      image: string | null;
    },
    body,
  };
}

interface FixtureUploadOptions {
  ownerId: string;
  purpose?: string;
  attachedTo?: { kind: string; id: ObjectId; at: Date } | null;
  orphanedAt?: Date | null;
}

async function insertUpload(options: FixtureUploadOptions) {
  uploadCounter += 1;
  const id = new ObjectId();
  const now = new Date();
  const doc = {
    _id: id,
    owner: new ObjectId(options.ownerId),
    purpose: options.purpose ?? "operator-profile",
    url: `https://i.ibb.co/s15test/operator-${uploadCounter}.png`,
    publicId: `img_s15_${uploadCounter}`,
    deleteUrl: `https://ibb.co/s15delete/${uploadCounter}`,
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

async function getUpload(id: string) {
  return db.collection("uploads").findOne({ _id: new ObjectId(id) });
}

async function getUser(id: string) {
  return db.collection("user").findOne({ _id: new ObjectId(id) });
}

async function getAccount(userId: string) {
  return db
    .collection("account")
    .findOne({ userId: new ObjectId(userId), providerId: "credential" });
}

async function insertRequest(
  operatorId: string,
  overrides: Record<string, unknown> = {},
) {
  requestCounter += 1;
  const now = new Date();
  const id = new ObjectId();
  const doc = {
    _id: id,
    requestNumber: `BS-2026-${String(requestCounter).padStart(6, "0")}`,
    customer: new ObjectId(),
    customerSnapshot: { name: `Customer ${requestCounter}` },
    status: "APPROVED",
    paymentStatus: "PENDING",
    pickup: {
      preferredDate: "2026-12-30",
      preferredTimeSlot: "MORNING",
    },
    items: [
      {
        _id: new ObjectId(),
        estimatedGrams: 1000,
        actualGrams: null,
        recyclableGrams: null,
        nonRecyclableGrams: null,
      },
    ],
    estimatedFeePoisha: 2500,
    finalFeePoisha: null,
    operator: new ObjectId(operatorId),
    assignedAt: now,
    collection: { collectedAt: null },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  await db.collection("collectionrequests").insertOne(doc);
  return id.toString();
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

function fieldErrors(res: request.Response) {
  return (res.body?.error?.fields ?? []) as Array<{ path: string; message: string }>;
}

const BASE_DTO_KEYS = [
  "active",
  "activeAssignments",
  "assignedRequests",
  "createdAt",
  "disabledAt",
  "email",
  "id",
  "image",
  "mustChangePassword",
  "name",
  "phone",
  "updatedAt",
];

const DETAIL_DTO_KEYS = [
  ...BASE_DTO_KEYS,
  "hasMoreAssignedRequests",
  "recentAssignedRequests",
  "stats",
].sort();

const REQUEST_SUMMARY_KEYS = [
  "assignedAt",
  "collectedGrams",
  "createdAt",
  "customerName",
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

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
});

beforeEach(async () => {
  await cleanAll();
  operatorCounter = 0;
  uploadCounter = 0;
  requestCounter = 0;
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("admin operators access control", () => {
  it("requires an admin session for every route and disables caching", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const operator = await createUser("operator");
    const id = new ObjectId().toString();

    const routes: Array<{
      method: "get" | "post" | "patch" | "delete";
      path: string;
      body?: Record<string, unknown>;
    }> = [
      { method: "get", path: "/api/admin/operators" },
      { method: "post", path: "/api/admin/operators", body: operatorBody() },
      { method: "get", path: `/api/admin/operators/${id}` },
      { method: "patch", path: `/api/admin/operators/${id}`, body: { name: "X" } },
      { method: "delete", path: `/api/admin/operators/${id}` },
      { method: "post", path: `/api/admin/operators/${id}/deactivate` },
      { method: "post", path: `/api/admin/operators/${id}/activate` },
    ];

    for (const route of routes) {
      const guest = await authed(route.method, route.path).send(route.body);
      expect(guest.status).toBe(401);
      expect(guest.headers["cache-control"]).toBe("no-store");
      expect(guest.body.error.code).toBe("UNAUTHENTICATED");

      for (const other of [customer, operator]) {
        const res = await authed(route.method, route.path, other.cookie).send(route.body);
        expect(res.status).toBe(403);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.body.error.code).toBe("FORBIDDEN");
      }
    }

    // A guest or non-admin never creates an operator account.
    expect(await db.collection("user").countDocuments({ role: "operator" })).toBe(1);

    const list = await authed("get", "/api/admin/operators", admin.cookie);
    expect(list.status).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
  });

  it("returns 404 OPERATOR_NOT_FOUND for malformed, unknown and non-operator ids", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer");
    const otherAdmin = await createUser("admin");
    const ids = ["not-an-id", new ObjectId().toString(), customer.userId, otherAdmin.userId];

    for (const id of ids) {
      const get = await authed("get", `/api/admin/operators/${id}`, admin.cookie);
      expect(get.status).toBe(404);
      expect(get.headers["cache-control"]).toBe("no-store");
      expect(get.body.error.code).toBe("OPERATOR_NOT_FOUND");

      const patch = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
        name: "Renamed",
      });
      expect(patch.status).toBe(404);
      expect(patch.body.error.code).toBe("OPERATOR_NOT_FOUND");

      const deactivate = await authed(
        "post",
        `/api/admin/operators/${id}/deactivate`,
        admin.cookie,
      );
      expect(deactivate.status).toBe(404);
      expect(deactivate.body.error.code).toBe("OPERATOR_NOT_FOUND");

      const activate = await authed(
        "post",
        `/api/admin/operators/${id}/activate`,
        admin.cookie,
      );
      expect(activate.status).toBe(404);
      expect(activate.body.error.code).toBe("OPERATOR_NOT_FOUND");

      const remove = await authed("delete", `/api/admin/operators/${id}`, admin.cookie);
      expect(remove.status).toBe(404);
      expect(remove.body.error.code).toBe("OPERATOR_NOT_FOUND");
    }

    // None of the non-operator accounts was modified.
    const customerDoc = await getUser(customer.userId);
    expect(customerDoc?.role).toBe("customer");
    expect(customerDoc?.name).toBe("Operator Admin");
    const adminDoc = await getUser(otherAdmin.userId);
    expect(adminDoc?.role).toBe("admin");
  });
});

describe("POST /api/admin/operators", () => {
  it("creates a credential operator account with a forced password change and no session", async () => {
    const admin = await createUser("admin");
    const body = operatorBody({
      name: "  Nusrat   Jahan  ",
      email: "Nusrat.Jahan@Example.COM",
      phone: "+880 1812-345678",
    });

    const res = await authed("post", "/api/admin/operators", admin.cookie).send(body);

    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(setCookies(res)).toEqual([]);
    const dto = res.body.data;
    expect(Object.keys(dto).sort()).toEqual(DETAIL_DTO_KEYS);
    expect(dto).toMatchObject({
      name: "Nusrat Jahan",
      email: "nusrat.jahan@example.com",
      phone: "01812345678",
      image: null,
      active: true,
      mustChangePassword: true,
      disabledAt: null,
      assignedRequests: 0,
      activeAssignments: 0,
      stats: {
        totalAssigned: 0,
        activeAssignments: 0,
        completedRequests: 0,
        collectedRequests: 0,
        collectedGrams: 0,
        recyclableGrams: 0,
        nonRecyclableGrams: 0,
      },
      recentAssignedRequests: [],
      hasMoreAssignedRequests: false,
    });
    expect(typeof dto.createdAt).toBe("string");
    expect(typeof dto.updatedAt).toBe("string");

    const userDoc = await getUser(dto.id);
    expect(userDoc).toMatchObject({
      name: "Nusrat Jahan",
      email: "nusrat.jahan@example.com",
      role: "operator",
      mustChangePassword: true,
      disabledAt: null,
      image: null,
      phone: "01812345678",
    });
    expect(userDoc?.createdAt).toBeInstanceOf(Date);

    const accountDoc = await getAccount(dto.id);
    expect(accountDoc).not.toBeNull();
    expect(accountDoc?.accountId).toBe(dto.id);
    expect(accountDoc?.providerId).toBe("credential");
    expect(typeof accountDoc?.password).toBe("string");
    expect(accountDoc?.password).not.toBe(body.temporaryPassword);
    expect(String(accountDoc?.password).length).toBeGreaterThan(20);
    expect(
      await db.collection("session").countDocuments({ userId: new ObjectId(dto.id) }),
    ).toBe(0);

    // The temporary password works for sign-in, but the operator is forced to
    // change it before any other protected endpoint responds.
    const login = await signIn("nusrat.jahan@example.com", TEMP_PASSWORD);
    expect(login.status).toBe(200);
    const operatorSession = sessionCookie(login);
    expect(operatorSession).toContain("binsmart.session_token=");
    const operatorCookie = await bearerFromSessionCookie(app, operatorSession);

    const me = await authed("get", "/api/me", operatorCookie);
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({
      id: dto.id,
      role: "operator",
      mustChangePassword: true,
      onboardingComplete: true,
    });

    const guard = await authed("get", "/api/admin/operators", operatorCookie);
    expect(guard.status).toBe(403);
    expect(guard.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
  });

  it("validates the strict create body and rejects role/status/price injection", async () => {
    const admin = await createUser("admin");
    const before = await db.collection("user").countDocuments({});

    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { ...operatorBody(), email: "not-an-email" },
      { ...operatorBody(), email: "   " },
      { ...operatorBody(), name: "   " },
      { ...operatorBody(), phone: "12345" },
      { ...operatorBody(), temporaryPassword: "short1" },
      { ...operatorBody(), temporaryPassword: "allletters" },
      { ...operatorBody(), temporaryPassword: "12345678" },
      { ...operatorBody(), role: "admin" },
      { ...operatorBody(), disabledAt: null },
      { ...operatorBody(), mustChangePassword: false },
      { ...operatorBody(), emailVerified: true },
      { ...operatorBody(), active: false },
      { ...operatorBody(), image: "https://example.com/a.png" },
      { ...operatorBody(), unknownField: "x" },
      { ...operatorBody(), imageUploadId: "not-an-object-id" },
    ];

    for (const payload of invalidBodies) {
      const res = await authed("post", "/api/admin/operators", admin.cookie).send(payload);
      expect(res.status).toBe(422);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }

    const badEmail = await authed("post", "/api/admin/operators", admin.cookie).send({
      ...operatorBody(),
      email: "not-an-email",
    });
    expect(fieldErrors(badEmail).some((field) => field.path === "email")).toBe(true);

    const badPhone = await authed("post", "/api/admin/operators", admin.cookie).send({
      ...operatorBody(),
      phone: "12345",
    });
    expect(fieldErrors(badPhone).some((field) => field.path === "phone")).toBe(true);

    const badPassword = await authed("post", "/api/admin/operators", admin.cookie).send({
      ...operatorBody(),
      temporaryPassword: "allletters",
    });
    expect(
      fieldErrors(badPassword).some(
        (field) => field.path === "temporaryPassword" && field.message.includes("number"),
      ),
    ).toBe(true);

    expect(await db.collection("user").countDocuments({})).toBe(before);
    expect(await db.collection("account").countDocuments({})).toBe(1);
  });

  it("rejects an email already used by any account with 409 EMAIL_TAKEN", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer", { email: "taken.customer@example.com" });

    for (const email of ["taken.customer@example.com", "TAKEN.CUSTOMER@EXAMPLE.COM", admin.email]) {
      const res = await authed("post", "/api/admin/operators", admin.cookie).send(
        operatorBody({ email }),
      );
      expect(res.status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("EMAIL_TAKEN");
      expect(
        fieldErrors(res).some(
          (field) => field.path === "email" && field.message.includes("already exists"),
        ),
      ).toBe(true);
    }

    expect(await db.collection("user").countDocuments({})).toBe(2);
    expect(await db.collection("user").countDocuments({ role: "operator" })).toBe(0);
    const customerDoc = await getUser(customer.userId);
    expect(customerDoc?.role).toBe("customer");
    expect(await db.collection("account").countDocuments({})).toBe(2);
  });

  it("claims an owned operator-profile upload on create and rejects bad uploads without creating accounts", async () => {
    const admin = await createUser("admin");
    const otherAdmin = await createUser("admin");
    const upload = await insertUpload({ ownerId: admin.userId });

    const created = await createOperator(admin.cookie, { imageUploadId: upload.id });
    expect(created.operator.image).toBe(upload.url);
    const createdId = created.operator.id;
    const userDoc = await getUser(createdId);
    expect(userDoc?.image).toBe(upload.url);
    const claimed = await getUpload(upload.id);
    expect(claimed?.orphanedAt).toBeNull();
    expect(String(claimed?.attachedTo?.kind)).toBe("user");
    expect(String(claimed?.attachedTo?.id)).toBe(createdId);

    const usersBefore = await db.collection("user").countDocuments({});
    const accountsBefore = await db.collection("account").countDocuments({});

    const foreign = await insertUpload({ ownerId: otherAdmin.userId });
    const wrongPurpose = await insertUpload({ ownerId: admin.userId, purpose: "category" });
    const ownProfilePurpose = await insertUpload({ ownerId: admin.userId, purpose: "profile" });
    const orphaned = await insertUpload({ ownerId: admin.userId, orphanedAt: new Date() });
    const alreadyAttached = await insertUpload({
      ownerId: admin.userId,
      attachedTo: { kind: "user", id: new ObjectId(createdId), at: new Date() },
    });

    for (const uploadId of [
      foreign.id,
      wrongPurpose.id,
      ownProfilePurpose.id,
      orphaned.id,
      new ObjectId().toString(),
    ]) {
      const res = await authed("post", "/api/admin/operators", admin.cookie).send(
        operatorBody({ imageUploadId: uploadId }),
      );
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("UPLOAD_NOT_FOUND");
    }

    const conflict = await authed("post", "/api/admin/operators", admin.cookie).send(
      operatorBody({ imageUploadId: alreadyAttached.id }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("UPLOAD_ALREADY_ATTACHED");

    // No failed request left an operator or credential behind.
    expect(await db.collection("user").countDocuments({})).toBe(usersBefore);
    expect(await db.collection("account").countDocuments({})).toBe(accountsBefore);
    expect((await getUpload(foreign.id))?.attachedTo).toBeNull();
    expect((await getUpload(orphaned.id))?.attachedTo).toBeNull();
  });
});

describe("GET /api/admin/operators", () => {
  it("lists only operators with search, active filter, sort, pagination and counts", async () => {
    const admin = await createUser("admin");
    const customer = await createUser("customer", { name: "Zara Customer" });

    const alpha = await createOperator(admin.cookie, {
      name: "Zara Alpha",
      email: "zara.alpha@example.com",
      phone: "01711111111",
    });
    const beta = await createOperator(admin.cookie, {
      name: "Amina Beta",
      email: "amina.beta@example.com",
      phone: "01722222222",
    });
    const gamma = await createOperator(admin.cookie, {
      name: "A+B Gamma",
      email: "gamma+tag@example.com",
      phone: "01733333333",
    });

    const base = Date.now();
    await db.collection("user").updateOne(
      { _id: new ObjectId(alpha.operator.id) },
      { $set: { createdAt: new Date(base - 3000), updatedAt: new Date(base - 1000) } },
    );
    await db.collection("user").updateOne(
      { _id: new ObjectId(beta.operator.id) },
      { $set: { createdAt: new Date(base - 2000), updatedAt: new Date(base - 3000) } },
    );
    await db.collection("user").updateOne(
      { _id: new ObjectId(gamma.operator.id) },
      { $set: { createdAt: new Date(base - 1000), updatedAt: new Date(base - 2000) } },
    );

    const deactivated = await authed(
      "post",
      `/api/admin/operators/${beta.operator.id}/deactivate`,
      admin.cookie,
    );
    expect(deactivated.status).toBe(200);

    const all = await authed("get", "/api/admin/operators?limit=50", admin.cookie);
    expect(all.status).toBe(200);
    expect(all.headers["cache-control"]).toBe("no-store");
    expect(all.body.meta).toEqual({
      page: 1,
      limit: 50,
      total: 3,
      pages: 1,
      counts: { all: 3, active: 2, inactive: 1 },
    });
    expect(all.body.data).toHaveLength(3);
    for (const row of all.body.data) {
      expect(Object.keys(row).sort()).toEqual([...BASE_DTO_KEYS].sort());
      expect(row.id).not.toBe(customer.userId);
      expect(row.email).not.toBe(customer.email);
    }

    // Search is literal and case-insensitive over name, email and phone.
    const byName = await authed(
      "get",
      "/api/admin/operators?q=AMINA%20BETA",
      admin.cookie,
    );
    expect(byName.body.data.map((row: { id: string }) => row.id)).toEqual([beta.operator.id]);
    expect(byName.body.meta.total).toBe(1);
    expect(byName.body.meta.counts).toEqual({ all: 3, active: 2, inactive: 1 });

    const byEmail = await authed("get", "/api/admin/operators?q=gamma%2Btag", admin.cookie);
    expect(byEmail.body.data.map((row: { id: string }) => row.id)).toEqual([gamma.operator.id]);

    const literal = await authed("get", "/api/admin/operators?q=A%2BB", admin.cookie);
    expect(literal.body.data.map((row: { id: string }) => row.id)).toEqual([gamma.operator.id]);

    const byPhone = await authed("get", "/api/admin/operators?q=01722222222", admin.cookie);
    expect(byPhone.body.data.map((row: { id: string }) => row.id)).toEqual([beta.operator.id]);

    const noMatch = await authed("get", "/api/admin/operators?q=zzzzzz", admin.cookie);
    expect(noMatch.body.data).toEqual([]);
    expect(noMatch.body.meta).toEqual({
      page: 1,
      limit: 10,
      total: 0,
      pages: 1,
      counts: { all: 3, active: 2, inactive: 1 },
    });

    const activeOnly = await authed(
      "get",
      "/api/admin/operators?active=false",
      admin.cookie,
    );
    expect(activeOnly.body.data.map((row: { id: string }) => row.id)).toEqual([
      beta.operator.id,
    ]);
    expect(activeOnly.body.data[0].active).toBe(false);

    const inactiveFalse = await authed(
      "get",
      "/api/admin/operators?active=true&sortBy=name&sortOrder=asc",
      admin.cookie,
    );
    expect(inactiveFalse.body.data.map((row: { id: string }) => row.id)).toEqual([
      gamma.operator.id,
      alpha.operator.id,
    ]);

    const byNameDesc = await authed(
      "get",
      "/api/admin/operators?sortBy=name&sortOrder=desc",
      admin.cookie,
    );
    // English collation ignores punctuation for primary ordering: "AB Gamma"
    // sorts before "Amina Beta" descending as well as ascending.
    expect(byNameDesc.body.data.map((row: { name: string }) => row.name)).toEqual([
      "Zara Alpha",
      "Amina Beta",
      "A+B Gamma",
    ]);

    const byEmailAsc = await authed(
      "get",
      "/api/admin/operators?sortBy=email&sortOrder=asc",
      admin.cookie,
    );
    expect(byEmailAsc.body.data.map((row: { email: string }) => row.email)).toEqual([
      "amina.beta@example.com",
      "gamma+tag@example.com",
      "zara.alpha@example.com",
    ]);

    // active:desc = active first (null disabledAt first), active:asc = inactive first.
    const activeDesc = await authed(
      "get",
      "/api/admin/operators?sortBy=active&sortOrder=desc",
      admin.cookie,
    );
    expect(activeDesc.body.data[2].id).toBe(beta.operator.id);
    expect(activeDesc.body.data.slice(0, 2).every((row: { active: boolean }) => row.active)).toBe(true);
    const activeAsc = await authed(
      "get",
      "/api/admin/operators?sortBy=active&sortOrder=asc",
      admin.cookie,
    );
    expect(activeAsc.body.data[0].id).toBe(beta.operator.id);
    expect(activeAsc.body.data[0].active).toBe(false);

    const byCreatedAsc = await authed(
      "get",
      "/api/admin/operators?sortBy=createdAt&sortOrder=asc",
      admin.cookie,
    );
    expect(byCreatedAsc.body.data.map((row: { id: string }) => row.id)).toEqual([
      alpha.operator.id,
      beta.operator.id,
      gamma.operator.id,
    ]);

    const byUpdatedAsc = await authed(
      "get",
      "/api/admin/operators?sortBy=updatedAt&sortOrder=asc",
      admin.cookie,
    );
    // Deactivating beta refreshed its updatedAt to "now", so it sorts last.
    expect(byUpdatedAsc.body.data.map((row: { id: string }) => row.id)).toEqual([
      gamma.operator.id,
      alpha.operator.id,
      beta.operator.id,
    ]);

    const page2 = await authed(
      "get",
      "/api/admin/operators?sortBy=createdAt&sortOrder=asc&limit=2&page=2",
      admin.cookie,
    );
    expect(page2.body.data.map((row: { id: string }) => row.id)).toEqual([gamma.operator.id]);
    expect(page2.body.meta).toEqual({
      page: 2,
      limit: 2,
      total: 3,
      pages: 2,
      counts: { all: 3, active: 2, inactive: 1 },
    });

    const pastPage = await authed(
      "get",
      "/api/admin/operators?sortBy=createdAt&sortOrder=asc&limit=2&page=5",
      admin.cookie,
    );
    expect(pastPage.body.data).toEqual([]);
    expect(pastPage.body.meta).toMatchObject({ page: 5, total: 3, pages: 2 });
  });

  it("validates list query parameters strictly", async () => {
    const admin = await createUser("admin");
    const invalidQueries = [
      "page=0",
      "page=abc",
      "page=1.5",
      "page=10001",
      "limit=0",
      "limit=51",
      "limit=abc",
      "q=" + "a".repeat(101),
      "active=yes",
      "active=",
      "sortBy=role",
      "sortBy=password",
      "sortOrder=up",
      "unknown=1",
    ];
    for (const query of invalidQueries) {
      const res = await authed("get", `/api/admin/operators?${query}`, admin.cookie);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("GET /api/admin/operators/:id", () => {
  it("returns stats and recent assigned requests derived from collection records", async () => {
    const admin = await createUser("admin");
    const { operator } = await createOperator(admin.cookie);
    const id = operator.id;

    const base = Date.now();
    const completed = await insertRequest(id, {
      requestNumber: "BS-2026-000101",
      status: "COMPLETED",
      paymentStatus: "PAID",
      customerSnapshot: { name: "Rahim Uddin" },
      pickup: { preferredDate: "2026-12-20", preferredTimeSlot: "EVENING" },
      items: [
        {
          _id: new ObjectId(),
          estimatedGrams: 1000,
          actualGrams: 1500,
          recyclableGrams: 1000,
          nonRecyclableGrams: 500,
        },
        {
          _id: new ObjectId(),
          estimatedGrams: 200,
          actualGrams: 300,
          recyclableGrams: 100,
          nonRecyclableGrams: 200,
        },
      ],
      estimatedFeePoisha: 3000,
      finalFeePoisha: 4200,
      collection: { collectedAt: new Date(base - 5000) },
      assignedAt: new Date(base - 10_000),
      createdAt: new Date(base - 20_000),
      updatedAt: new Date(base - 4000),
    });
    const awaiting = await insertRequest(id, {
      requestNumber: "BS-2026-000102",
      status: "AWAITING_PAYMENT",
      paymentStatus: "PENDING",
      customerSnapshot: { name: "Karim Mia" },
      pickup: { preferredDate: "2026-12-22", preferredTimeSlot: "AFTERNOON" },
      items: [
        {
          _id: new ObjectId(),
          estimatedGrams: 500,
          actualGrams: 700,
          recyclableGrams: 400,
          nonRecyclableGrams: 300,
        },
      ],
      estimatedFeePoisha: 1500,
      finalFeePoisha: 2100,
      collection: { collectedAt: new Date(base - 2000) },
      assignedAt: new Date(base - 8000),
      createdAt: new Date(base - 15_000),
      updatedAt: new Date(base - 2000),
    });
    const paid = await insertRequest(id, {
      requestNumber: "BS-2026-000103",
      status: "PAID",
      paymentStatus: "PAID",
      customerSnapshot: { name: "Salma Begum" },
      pickup: { preferredDate: "2026-12-23", preferredTimeSlot: "MORNING" },
      items: [
        {
          _id: new ObjectId(),
          estimatedGrams: 400,
          actualGrams: 450,
          recyclableGrams: 250,
          nonRecyclableGrams: 200,
        },
      ],
      estimatedFeePoisha: 800,
      finalFeePoisha: 900,
      collection: { collectedAt: new Date(base - 1000) },
      assignedAt: new Date(base - 9000),
      createdAt: new Date(base - 12_000),
      updatedAt: new Date(base - 1000),
    });
    await insertRequest(id, {
      requestNumber: "BS-2026-000104",
      status: "REJECTED",
      paymentStatus: "UNPAID",
      customerSnapshot: { name: "Jabbar Ali" },
      items: [{ _id: new ObjectId(), estimatedGrams: 250 }],
      assignedAt: new Date(base - 12_000),
      createdAt: new Date(base - 30_000),
      updatedAt: new Date(base - 12_000),
    });
    // Another operator's request must not leak into this operator's stats.
    const other = await createOperator(admin.cookie);
    await insertRequest(other.operator.id, {
      requestNumber: "BS-2026-000105",
      status: "COMPLETED",
      items: [
        {
          _id: new ObjectId(),
          estimatedGrams: 9999,
          actualGrams: 9999,
          recyclableGrams: 9999,
          nonRecyclableGrams: 0,
        },
      ],
      collection: { collectedAt: new Date() },
    });

    const res = await authed("get", `/api/admin/operators/${id}`, admin.cookie);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.body.data;
    expect(Object.keys(data).sort()).toEqual(DETAIL_DTO_KEYS);
    expect(data).toMatchObject({
      id,
      assignedRequests: 4,
      activeAssignments: 2,
      stats: {
        totalAssigned: 4,
        activeAssignments: 2,
        completedRequests: 1,
        collectedRequests: 3,
        collectedGrams: 2950,
        recyclableGrams: 1750,
        nonRecyclableGrams: 1200,
      },
      hasMoreAssignedRequests: false,
    });
    expect(Array.isArray(data.recentAssignedRequests)).toBe(true);
    expect(data.recentAssignedRequests).toHaveLength(4);
    for (const request of data.recentAssignedRequests) {
      expect(Object.keys(request).sort()).toEqual([...REQUEST_SUMMARY_KEYS].sort());
    }
    expect(data.recentAssignedRequests.map((r: { requestNumber: string }) => r.requestNumber)).toEqual([
      "BS-2026-000102",
      "BS-2026-000103",
      "BS-2026-000101",
      "BS-2026-000104",
    ]);
    const summary = data.recentAssignedRequests.find(
      (r: { requestNumber: string }) => r.requestNumber === "BS-2026-000101",
    );
    expect(summary).toMatchObject({
      status: "COMPLETED",
      paymentStatus: "PAID",
      customerName: "Rahim Uddin",
      preferredDate: "2026-12-20",
      preferredTimeSlot: "EVENING",
      estimatedFeePoisha: 3000,
      finalFeePoisha: 4200,
      itemCount: 2,
      totalEstimatedGrams: 1200,
      collectedGrams: 1800,
    });
    const rejected = data.recentAssignedRequests.find(
      (r: { requestNumber: string }) => r.requestNumber === "BS-2026-000104",
    );
    expect(rejected).toMatchObject({
      finalFeePoisha: null,
      collectedGrams: 0,
      totalEstimatedGrams: 250,
    });
    expect(rejected.collectedGrams).toBe(0);
    expect(completed).not.toBe(awaiting);
    expect(paid).toBeTruthy();
  });

  it("caps recentAssignedRequests at 50 and reports hasMoreAssignedRequests", async () => {
    const admin = await createUser("admin");
    const { operator } = await createOperator(admin.cookie);
    const docs = Array.from({ length: 52 }, (_, index) => {
      const now = new Date(Date.now() - index * 1000);
      return {
        _id: new ObjectId(),
        requestNumber: `BS-2026-${String(500 + index).padStart(6, "0")}`,
        customer: new ObjectId(),
        customerSnapshot: { name: `Customer ${index}` },
        status: "REJECTED",
        paymentStatus: "UNPAID",
        pickup: { preferredDate: "2026-12-30", preferredTimeSlot: "MORNING" },
        items: [{ _id: new ObjectId(), estimatedGrams: 100 }],
        estimatedFeePoisha: 100,
        finalFeePoisha: null,
        operator: new ObjectId(operator.id),
        assignedAt: now,
        collection: { collectedAt: null },
        createdAt: now,
        updatedAt: now,
      };
    });
    await db.collection("collectionrequests").insertMany(docs);

    const res = await authed("get", `/api/admin/operators/${operator.id}`, admin.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.recentAssignedRequests).toHaveLength(50);
    expect(res.body.data.hasMoreAssignedRequests).toBe(true);
    expect(res.body.data.assignedRequests).toBe(52);
    expect(res.body.data.stats.totalAssigned).toBe(52);
    expect(res.body.data.recentAssignedRequests[0].requestNumber).toBe("BS-2026-000500");
    expect(res.body.data.recentAssignedRequests[49].requestNumber).toBe("BS-2026-000549");
  });
});

describe("PATCH /api/admin/operators/:id", () => {
  it("updates only provided name and phone fields without touching credentials", async () => {
    const admin = await createUser("admin");
    const { operator } = await createOperator(admin.cookie);
    const id = operator.id;
    const beforeUser = await getUser(id);
    const beforeAccount = await getAccount(id);

    const nameRes = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      name: "  Updated   Operator  ",
    });
    expect(nameRes.status).toBe(200);
    expect(nameRes.headers["cache-control"]).toBe("no-store");
    expect(nameRes.body.data).toMatchObject({
      id,
      name: "Updated Operator",
      email: operator.email,
      phone: "01712345678",
      active: true,
      mustChangePassword: true,
    });
    expect(Object.keys(nameRes.body.data).sort()).toEqual(DETAIL_DTO_KEYS);
    expect((await getUser(id))?.email).toBe(beforeUser?.email);

    const phoneRes = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      phone: "+880 1912-345678",
    });
    expect(phoneRes.status).toBe(200);
    expect(phoneRes.body.data).toMatchObject({
      name: "Updated Operator",
      phone: "01912345678",
    });

    const afterAccount = await getAccount(id);
    expect(afterAccount?.password).toBe(beforeAccount?.password);
    expect(String(afterAccount?._id)).toBe(String(beforeAccount?._id));

    const sameRes = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      name: "Updated Operator",
    });
    expect(sameRes.status).toBe(200);
    expect(sameRes.body.data.name).toBe("Updated Operator");
  });

  it("rejects forbidden, unknown and empty update fields", async () => {
    const admin = await createUser("admin");
    const { operator } = await createOperator(admin.cookie);
    const id = operator.id;

    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { email: "other@example.com" },
      { role: "admin" },
      { password: "NewPass123" },
      { temporaryPassword: "NewPass123" },
      { mustChangePassword: false },
      { disabledAt: null },
      { active: false },
      { name: "   " },
      { phone: "123" },
      { unknownField: "x" },
    ];
    for (const payload of invalidBodies) {
      const res = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send(payload);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }

    const doc = await getUser(id);
    expect(doc).toMatchObject({
      name: operator.name,
      email: operator.email,
      phone: "01712345678",
      role: "operator",
      mustChangePassword: true,
      disabledAt: null,
    });
  });

  it("replaces and clears the operator image while orphaning previous uploads", async () => {
    const admin = await createUser("admin");
    const otherAdmin = await createUser("admin");
    const firstUpload = await insertUpload({ ownerId: admin.userId });
    const { operator } = await createOperator(admin.cookie, {
      imageUploadId: firstUpload.id,
    });
    const id = operator.id;

    const secondUpload = await insertUpload({ ownerId: admin.userId });
    const thirdUpload = await insertUpload({ ownerId: admin.userId });
    const ownProfileUpload = await insertUpload({ ownerId: admin.userId, purpose: "profile" });
    const otherOperator = await createOperator(admin.cookie);

    // Replace with a new owned upload.
    const replaced = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      imageUploadId: secondUpload.id,
    });
    expect(replaced.status).toBe(200);
    expect(replaced.body.data.image).toBe(secondUpload.url);
    expect((await getUser(id))?.image).toBe(secondUpload.url);
    const firstAfter = await getUpload(firstUpload.id);
    expect(firstAfter?.orphanedAt).toBeInstanceOf(Date);
    expect(firstAfter?.attachedTo).toBeNull();
    const secondAfter = await getUpload(secondUpload.id);
    expect(secondAfter?.orphanedAt).toBeNull();
    expect(String(secondAfter?.attachedTo?.id)).toBe(id);

    // Re-sending the same attached upload is idempotent.
    const same = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      imageUploadId: secondUpload.id,
    });
    expect(same.status).toBe(200);
    expect(same.body.data.image).toBe(secondUpload.url);
    expect((await getUpload(secondUpload.id))?.orphanedAt).toBeNull();

    // Replace and simulate a stale profile-purpose upload previously attached.
    await db.collection("uploads").updateOne(
      { _id: new ObjectId(ownProfileUpload.id) },
      {
        $set: {
          attachedTo: { kind: "user", id: new ObjectId(id), at: new Date() },
        },
      },
    );
    const third = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      imageUploadId: thirdUpload.id,
    });
    expect(third.status).toBe(200);
    expect(third.body.data.image).toBe(thirdUpload.url);
    expect((await getUpload(secondUpload.id))?.orphanedAt).toBeInstanceOf(Date);
    expect((await getUpload(ownProfileUpload.id))?.orphanedAt).toBeInstanceOf(Date);
    expect((await getUpload(thirdUpload.id))?.orphanedAt).toBeNull();

    // Bad uploads are rejected and leave the current image untouched.
    const foreign = await insertUpload({ ownerId: otherAdmin.userId });
    const wrongPurpose = await insertUpload({ ownerId: admin.userId, purpose: "category" });
    const orphaned = await insertUpload({ ownerId: admin.userId, orphanedAt: new Date() });
    const attachedElsewhere = await insertUpload({ ownerId: admin.userId });
    await db.collection("uploads").updateOne(
      { _id: new ObjectId(attachedElsewhere.id) },
      {
        $set: {
          attachedTo: {
            kind: "user",
            id: new ObjectId(otherOperator.operator.id),
            at: new Date(),
          },
        },
      },
    );

    for (const uploadId of [
      foreign.id,
      wrongPurpose.id,
      orphaned.id,
      new ObjectId().toString(),
    ]) {
      const res = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
        imageUploadId: uploadId,
      });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("UPLOAD_NOT_FOUND");
    }
    const conflict = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      imageUploadId: attachedElsewhere.id,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("UPLOAD_ALREADY_ATTACHED");
    expect((await getUser(id))?.image).toBe(thirdUpload.url);
    expect((await getUpload(thirdUpload.id))?.orphanedAt).toBeNull();

    // Clear the photo: user.image becomes null and the attached upload is orphaned.
    const cleared = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      imageUploadId: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.image).toBeNull();
    expect((await getUser(id))?.image).toBeNull();
    expect((await getUpload(thirdUpload.id))?.orphanedAt).toBeInstanceOf(Date);
    expect((await getUpload(thirdUpload.id))?.attachedTo).toBeNull();

    // Clearing again is harmless.
    const clearedAgain = await authed("patch", `/api/admin/operators/${id}`, admin.cookie).send({
      imageUploadId: null,
    });
    expect(clearedAgain.status).toBe(200);
    expect(clearedAgain.body.data.image).toBeNull();
  });
});

describe("operator deactivate and activate", () => {
  it("deactivates an unused operator, revokes sessions and blocks sign-in until reactivated", async () => {
    const admin = await createUser("admin");
    const { operator } = await createOperator(admin.cookie);
    const id = operator.id;

    const login = await signIn(operator.email, TEMP_PASSWORD);
    expect(login.status).toBe(200);
    const operatorCookie = await bearerFromSessionCookie(app, sessionCookie(login));
    expect(
      await db.collection("session").countDocuments({ userId: new ObjectId(id) }),
    ).toBe(1);

    const deactivated = await authed(
      "post",
      `/api/admin/operators/${id}/deactivate`,
      admin.cookie,
    );
    expect(deactivated.status).toBe(200);
    expect(deactivated.headers["cache-control"]).toBe("no-store");
    expect(deactivated.body.data).toMatchObject({
      id,
      active: false,
      mustChangePassword: true,
    });
    expect(typeof deactivated.body.data.disabledAt).toBe("string");
    expect(Object.keys(deactivated.body.data).sort()).toEqual(DETAIL_DTO_KEYS);
    expect((await getUser(id))?.disabledAt).toBeInstanceOf(Date);
    expect(
      await db.collection("session").countDocuments({ userId: new ObjectId(id) }),
    ).toBe(0);

    const stale = await authed("get", "/api/me", operatorCookie);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe("UNAUTHENTICATED");

    const blockedLogin = await signIn(operator.email, TEMP_PASSWORD);
    expect(blockedLogin.status).toBe(403);
    expect(setCookies(blockedLogin)).toEqual([]);
    expect(
      await db.collection("session").countDocuments({ userId: new ObjectId(id) }),
    ).toBe(0);

    // Idempotent: a second deactivate keeps the same disabledAt.
    const again = await authed(
      "post",
      `/api/admin/operators/${id}/deactivate`,
      admin.cookie,
    );
    expect(again.status).toBe(200);
    expect(again.body.data.disabledAt).toBe(deactivated.body.data.disabledAt);

    const activated = await authed(
      "post",
      `/api/admin/operators/${id}/activate`,
      admin.cookie,
    );
    expect(activated.status).toBe(200);
    expect(activated.headers["cache-control"]).toBe("no-store");
    expect(activated.body.data).toMatchObject({ id, active: true, disabledAt: null });
    expect((await getUser(id))?.disabledAt).toBeNull();

    // Old sessions stay revoked after reactivation.
    const stillStale = await authed("get", "/api/me", operatorCookie);
    expect(stillStale.status).toBe(401);

    const loginAgain = await signIn(operator.email, TEMP_PASSWORD);
    expect(loginAgain.status).toBe(200);

    const activateAgain = await authed(
      "post",
      `/api/admin/operators/${id}/activate`,
      admin.cookie,
    );
    expect(activateAgain.status).toBe(200);
    expect(activateAgain.body.data).toMatchObject({ id, active: true, disabledAt: null });
  });

  it("refuses deactivation while any assigned request is non-terminal", async () => {
    const admin = await createUser("admin");
    const blocking = ["APPROVED", "SCHEDULED", "COLLECTED", "AWAITING_PAYMENT", "PAID"];

    for (const status of blocking) {
      const { operator } = await createOperator(admin.cookie);
      await insertRequest(operator.id, { status });

      const res = await authed(
        "post",
        `/api/admin/operators/${operator.id}/deactivate`,
        admin.cookie,
      );
      expect(res.status, status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("OPERATOR_ACTIVE_ASSIGNMENTS");
      const doc = await getUser(operator.id);
      expect(doc?.disabledAt, status).toBeNull();
    }

    // Terminal/historical statuses do not block deactivation.
    const { operator } = await createOperator(admin.cookie);
    await insertRequest(operator.id, { status: "COMPLETED" });
    await insertRequest(operator.id, { status: "REJECTED" });
    await insertRequest(operator.id, { status: "CANCELLED" });
    const allowed = await authed(
      "post",
      `/api/admin/operators/${operator.id}/deactivate`,
      admin.cookie,
    );
    expect(allowed.status).toBe(200);
    expect(allowed.body.data).toMatchObject({ id: operator.id, active: false });

    // Requests assigned to other operators do not block this operator.
    const first = await createOperator(admin.cookie);
    const second = await createOperator(admin.cookie);
    await insertRequest(second.operator.id, { status: "APPROVED" });
    const unaffected = await authed(
      "post",
      `/api/admin/operators/${first.operator.id}/deactivate`,
      admin.cookie,
    );
    expect(unaffected.status).toBe(200);
    expect(unaffected.body.data.active).toBe(false);
  });
});

describe("DELETE /api/admin/operators/:id", () => {
  it("deletes an unused operator, credential and sessions, and orphans attached uploads", async () => {
    const admin = await createUser("admin");
    const upload = await insertUpload({ ownerId: admin.userId });
    const { operator, body } = await createOperator(admin.cookie, {
      imageUploadId: upload.id,
    });
    const id = operator.id;
    const login = await signIn(operator.email, TEMP_PASSWORD);
    expect(login.status).toBe(200);
    expect(await getAccount(id)).not.toBeNull();
    expect(
      await db.collection("session").countDocuments({ userId: new ObjectId(id) }),
    ).toBe(1);

    const res = await authed("delete", `/api/admin/operators/${id}`, admin.cookie);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({ data: { id, deleted: true } });
    expect(await getUser(id)).toBeNull();
    expect(await getAccount(id)).toBeNull();
    expect(
      await db.collection("session").countDocuments({ userId: new ObjectId(id) }),
    ).toBe(0);
    const orphan = await getUpload(upload.id);
    expect(orphan?.orphanedAt).toBeInstanceOf(Date);
    expect(orphan?.attachedTo).toBeNull();

    const missing = await authed("get", `/api/admin/operators/${id}`, admin.cookie);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("OPERATOR_NOT_FOUND");

    // The freed email can be used for a new operator account.
    const reused = await createOperator(admin.cookie, { email: body.email });
    expect(reused.operator.email).toBe(body.email);
  });

  it("refuses deletion once any request, including a historical one, was assigned", async () => {
    const admin = await createUser("admin");

    for (const status of ["COMPLETED", "CANCELLED", "REJECTED"]) {
      const { operator } = await createOperator(admin.cookie);
      await insertRequest(operator.id, { status });

      const res = await authed("delete", `/api/admin/operators/${operator.id}`, admin.cookie);
      expect(res.status, status).toBe(409);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.code).toBe("OPERATOR_IN_USE");
      expect(await getUser(operator.id)).not.toBeNull();
      expect(await getAccount(operator.id)).not.toBeNull();
    }
  });
});
