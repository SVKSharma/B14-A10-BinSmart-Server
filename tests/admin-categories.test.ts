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
import { WasteCategoryModel } from "../src/models/waste-category.js";
import {
  parsePricePerKgToPoisha,
  slugifyCategoryName,
} from "../src/services/admin-categories.js";

const ORIGIN = env.clientUrl;
const app = createApp({ rateLimit: { limit: 20_000, windowMs: 60_000 } });
const TEST_PASSWORD = "S12_SECRET_PASSWORD_7Q2W9E";

let db: Db;
let emailCounter = 0;
let uploadCounter = 0;

function nextEmail(prefix = "admincat"): string {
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

async function createUser(role: Role = "admin") {
  const body = {
    name: "Category Admin",
    email: nextEmail(),
    password: TEST_PASSWORD,
    phone: "01712345678",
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
  return { cookie: auth, userId, email: String(body.email).toLowerCase() };
}

interface FixtureUploadOptions {
  ownerId: string;
  purpose?: string;
  attachedTo?: { kind: string; id: ObjectId; at: Date } | null;
  orphanedAt?: Date | null;
  publicId?: string;
}

async function insertUpload(options: FixtureUploadOptions) {
  uploadCounter += 1;
  const id = new ObjectId();
  const now = new Date();
  const doc = {
    _id: id,
    owner: new ObjectId(options.ownerId),
    purpose: options.purpose ?? "category",
    url: `https://i.ibb.co/s12test/category-${uploadCounter}.png`,
    publicId: options.publicId ?? `img_s12_${uploadCounter}`,
    deleteUrl: `https://ibb.co/s12delete/${uploadCounter}`,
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

function baseCategoryBody(imageUploadId: string, overrides: Record<string, unknown> = {}) {
  return {
    name: "Compostable Kitchen Scraps",
    description: "Fruit peels, vegetable trimmings and other soft kitchen scraps.",
    imageUploadId,
    acceptedExamples: ["Fruit peels", "Vegetable trimmings", "Tea leaves"],
    pricePerKg: "7.50",
    active: true,
    ...overrides,
  };
}

function adminRequest(
  method: "get" | "post" | "patch" | "delete",
  path: string,
  cookie?: string,
) {
  const req = request(app)[method](path);
  if (cookie) req.set("Authorization", cookie);
  return req;
}

async function createCategoryViaApi(
  cookie: string,
  ownerId: string,
  overrides: Record<string, unknown> = {},
) {
  const upload = await insertUpload({ ownerId });
  const res = await adminRequest("post", "/api/admin/categories", cookie).send(
    baseCategoryBody(upload.id, overrides),
  );
  expect(res.status).toBe(201);
  return { res, category: res.body.data, upload };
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
      "collectionrequests",
    ].map((name) => db.collection(name).deleteMany({})),
  );
}

beforeAll(async () => {
  if (!env.databaseName.endsWith("_test")) {
    throw new Error("Integration tests require a *_test database");
  }
  await connectDatabase();
  db = getDatabase();
  await WasteCategoryModel.init();
});

beforeEach(async () => {
  await cleanAll();
  uploadCounter = 0;
});

afterAll(async () => {
  await cleanAll();
  resetAuthRuntime();
  await disconnectDatabase();
});

describe("admin category helpers", () => {
  it("parses BDT prices into exact integer poisha", () => {
    expect(parsePricePerKgToPoisha("25")).toBe(2500);
    expect(parsePricePerKgToPoisha("25.5")).toBe(2550);
    expect(parsePricePerKgToPoisha(" 0.05 ")).toBe(5);
    expect(parsePricePerKgToPoisha(12.34)).toBe(1234);
    expect(parsePricePerKgToPoisha(0)).toBeNull();
    expect(parsePricePerKgToPoisha("-4")).toBeNull();
    expect(parsePricePerKgToPoisha("0.001")).toBeNull();
    expect(parsePricePerKgToPoisha("100000.01")).toBeNull();
    expect(parsePricePerKgToPoisha("abc")).toBeNull();
    expect(parsePricePerKgToPoisha("1,200")).toBeNull();
    expect(parsePricePerKgToPoisha(Number.NaN)).toBeNull();
    expect(parsePricePerKgToPoisha(null)).toBeNull();
    expect(parsePricePerKgToPoisha("100000")).toBe(10_000_000);
  });

  it("generates URL-safe slugs from category names", () => {
    expect(slugifyCategoryName("Plastic & Packaging")).toBe("plastic-and-packaging");
    expect(slugifyCategoryName("  E-Waste / Electronics  ")).toBe("e-waste-electronics");
    expect(slugifyCategoryName("!!!")).toBe("category");
    expect(slugifyCategoryName("Café Organic")).toBe("cafe-organic");
  });
});

describe("admin category authorization", () => {
  it("rejects unauthenticated requests with 401 and no-store", async () => {
    const list = await adminRequest("get", "/api/admin/categories");
    expect(list.status).toBe(401);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body.error.code).toBe("UNAUTHENTICATED");

    for (const [method, path] of [
      ["post", "/api/admin/categories"],
      ["get", "/api/admin/categories/507f1f77bcf86cd799439011"],
      ["patch", "/api/admin/categories/507f1f77bcf86cd799439011"],
      ["delete", "/api/admin/categories/507f1f77bcf86cd799439011"],
    ] as const) {
      const res = await adminRequest(method, path).send({ name: "X" });
      expect(res.status).toBe(401);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    expect(await db.collection("wastecategories").countDocuments({})).toBe(0);
  });

  it("forbids customers and operators from every admin category route", async () => {
    const admin = await createUser("admin");
    const { category, upload } = await createCategoryViaApi(admin.cookie, admin.userId);
    const customer = await createUser("customer");
    const operator = await createUser("operator");

    for (const actor of [customer, operator]) {
      const list = await adminRequest("get", "/api/admin/categories", actor.cookie);
      expect(list.status).toBe(403);
      expect(list.body.error.code).toBe("FORBIDDEN");
      const listWithQuery = await adminRequest(
        "get",
        "/api/admin/categories?active=true&sortBy=name",
        actor.cookie,
      );
      expect(listWithQuery.status).toBe(403);
      const detail = await adminRequest(
        "get",
        `/api/admin/categories/${category.id}`,
        actor.cookie,
      );
      expect(detail.status).toBe(403);
      const create = await adminRequest("post", "/api/admin/categories", actor.cookie).send(
        baseCategoryBody(upload.id),
      );
      expect(create.status).toBe(403);
      const patch = await adminRequest(
        "patch",
        `/api/admin/categories/${category.id}`,
        actor.cookie,
      ).send({ active: false });
      expect(patch.status).toBe(403);
      const del = await adminRequest(
        "delete",
        `/api/admin/categories/${category.id}`,
        actor.cookie,
      );
      expect(del.status).toBe(403);
    }

    // Nothing was changed by the forbidden calls.
    const stillThere = await adminRequest(
      "get",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(stillThere.status).toBe(200);
    expect(stillThere.body.data.active).toBe(true);
    expect(stillThere.body.data.name).toBe(category.name);
  });

  it("rejects disabled admin accounts immediately", async () => {
    const admin = await createUser("admin");
    await db
      .collection("user")
      .updateOne({ _id: new ObjectId(admin.userId) }, { $set: { disabledAt: new Date() } });

    const res = await adminRequest("get", "/api/admin/categories", admin.cookie);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ACCOUNT_DISABLED");
  });

  it("rejects admins who must change their temporary password", async () => {
    const admin = await createUser("admin");
    await db
      .collection("user")
      .updateOne(
        { _id: new ObjectId(admin.userId) },
        { $set: { mustChangePassword: true } },
      );

    const res = await adminRequest("get", "/api/admin/categories", admin.cookie);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
  });
});

describe("POST /api/admin/categories", () => {
  it("creates an active category from an owned category upload and exposes it publicly", async () => {
    const admin = await createUser("admin");
    const upload = await insertUpload({ ownerId: admin.userId });
    const res = await adminRequest("post", "/api/admin/categories", admin.cookie).send(
      baseCategoryBody(upload.id, { active: undefined }),
    );

    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const created = res.body.data;
    expect(created).toMatchObject({
      name: "Compostable Kitchen Scraps",
      slug: "compostable-kitchen-scraps",
      description: "Fruit peels, vegetable trimmings and other soft kitchen scraps.",
      acceptedExamples: ["Fruit peels", "Vegetable trimmings", "Tea leaves"],
      pricePerKgPoisha: 750,
      pricePerKg: "7.50",
      active: true,
      inUse: false,
      image: { url: upload.url, publicId: upload.publicId },
    });
    expect(created.id).toMatch(/^[0-9a-f]{24}$/);
    expect(typeof created.createdAt).toBe("string");
    expect(typeof created.updatedAt).toBe("string");

    const storedUpload = await getUpload(upload.id);
    expect(storedUpload?.attachedTo).toMatchObject({ kind: "category" });
    expect(String(storedUpload?.attachedTo?.id)).toBe(created.id);

    const publicList = await request(app).get("/api/public/categories");
    expect(publicList.status).toBe(200);
    expect(publicList.body.data.map((c: { slug: string }) => c.slug)).toEqual([
      "compostable-kitchen-scraps",
    ]);
    const publicDetail = await request(app).get(
      "/api/public/categories/compostable-kitchen-scraps",
    );
    expect(publicDetail.status).toBe(200);
    expect(publicDetail.body.data.pricePerKgPoisha).toBe(750);
  });

  it("trims and collapses whitespace, keeps the admin's own inactive state, and assigns unique slugs", async () => {
    const admin = await createUser("admin");
    const first = await createCategoryViaApi(admin.cookie, admin.userId, {
      name: "  Food   Scraps  ",
      acceptedExamples: ["  Apple cores ", "Banana peels"],
      pricePerKg: 3,
      active: false,
    });
    expect(first.category.name).toBe("Food Scraps");
    expect(first.category.slug).toBe("food-scraps");
    expect(first.category.acceptedExamples).toEqual(["Apple cores", "Banana peels"]);
    expect(first.category.pricePerKgPoisha).toBe(300);
    expect(first.category.pricePerKg).toBe("3.00");
    expect(first.category.active).toBe(false);

    const second = await createCategoryViaApi(admin.cookie, admin.userId, {
      name: "Food Scraps",
      active: false,
    });
    expect(second.category.slug).toBe("food-scraps-2");

    const publicList = await request(app).get("/api/public/categories");
    expect(publicList.body.data).toEqual([]);
  });

  it("returns field errors for invalid payloads without consuming the upload", async () => {
    const admin = await createUser("admin");
    const upload = await insertUpload({ ownerId: admin.userId });

    const invalidBodies: Array<{ body: Record<string, unknown>; path: string }> = [
      { body: { ...baseCategoryBody(upload.id), name: "   " }, path: "name" },
      { body: { ...baseCategoryBody(upload.id), name: "x".repeat(81) }, path: "name" },
      { body: { ...baseCategoryBody(upload.id), description: "" }, path: "description" },
      {
        body: { ...baseCategoryBody(upload.id), description: "x".repeat(1001) },
        path: "description",
      },
      { body: { ...baseCategoryBody(upload.id), acceptedExamples: [] }, path: "acceptedExamples" },
      {
        body: { ...baseCategoryBody(upload.id), acceptedExamples: ["  "] },
        path: "acceptedExamples.0",
      },
      {
        body: {
          ...baseCategoryBody(upload.id),
          acceptedExamples: Array.from({ length: 9 }, (_, i) => `Example ${i + 1}`),
        },
        path: "acceptedExamples",
      },
      {
        body: {
          ...baseCategoryBody(upload.id),
          acceptedExamples: ["Bottles", " bottles "],
        },
        path: "acceptedExamples.1",
      },
      {
        body: {
          ...baseCategoryBody(upload.id),
          acceptedExamples: ["x".repeat(121)],
        },
        path: "acceptedExamples.0",
      },
      { body: { ...baseCategoryBody(upload.id), pricePerKg: "0" }, path: "pricePerKg" },
      { body: { ...baseCategoryBody(upload.id), pricePerKg: "-5" }, path: "pricePerKg" },
      { body: { ...baseCategoryBody(upload.id), pricePerKg: "12.345" }, path: "pricePerKg" },
      { body: { ...baseCategoryBody(upload.id), pricePerKg: "100000.01" }, path: "pricePerKg" },
      { body: { ...baseCategoryBody(upload.id), active: "yes" }, path: "active" },
      { body: { ...baseCategoryBody(upload.id), slug: "custom-slug" }, path: "" },
      { body: { ...baseCategoryBody(upload.id), role: "customer" }, path: "" },
      { body: { ...baseCategoryBody(upload.id), image: { url: "x" } }, path: "" },
      { body: { name: "No upload" }, path: "imageUploadId" },
    ];

    for (const { body, path } of invalidBodies) {
      const res = await adminRequest("post", "/api/admin/categories", admin.cookie).send(body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      if (path) {
        expect(
          res.body.error.fields.some((field: { path: string }) => field.path === path),
          `expected field ${path} in ${JSON.stringify(res.body.error.fields)}`,
        ).toBe(true);
      }
    }

    expect(await db.collection("wastecategories").countDocuments({})).toBe(0);
    const untouched = await getUpload(upload.id);
    expect(untouched?.attachedTo).toBeNull();
    expect(untouched?.orphanedAt).toBeNull();
  });

  it("rejects missing, malformed, foreign, wrong-purpose, attached and orphaned uploads", async () => {
    const admin = await createUser("admin");
    const otherAdmin = await createUser("admin");
    const attachedUpload = await insertUpload({
      ownerId: admin.userId,
      attachedTo: { kind: "category", id: new ObjectId(), at: new Date() },
    });
    const foreignUpload = await insertUpload({ ownerId: otherAdmin.userId });
    const profileUpload = await insertUpload({ ownerId: admin.userId, purpose: "profile" });
    const orphanedUpload = await insertUpload({
      ownerId: admin.userId,
      orphanedAt: new Date(),
    });

    const cases: Array<{ id: unknown; status: number; code: string }> = [
      { id: "not-an-id", status: 422, code: "VALIDATION_ERROR" },
      { id: new ObjectId().toString(), status: 404, code: "UPLOAD_NOT_FOUND" },
      { id: foreignUpload.id, status: 404, code: "UPLOAD_NOT_FOUND" },
      { id: profileUpload.id, status: 404, code: "UPLOAD_NOT_FOUND" },
      { id: orphanedUpload.id, status: 404, code: "UPLOAD_NOT_FOUND" },
      { id: attachedUpload.id, status: 409, code: "UPLOAD_ALREADY_ATTACHED" },
    ];

    for (const testCase of cases) {
      const res = await adminRequest("post", "/api/admin/categories", admin.cookie).send(
        baseCategoryBody(String(testCase.id)),
      );
      expect(res.status, String(testCase.id)).toBe(testCase.status);
      expect(res.body.error.code).toBe(testCase.code);
    }

    expect(await db.collection("wastecategories").countDocuments({})).toBe(0);
    expect((await getUpload(profileUpload.id))?.attachedTo).toBeNull();
    expect((await getUpload(orphanedUpload.id))?.orphanedAt).not.toBeNull();
  });

  it("rejects non-object and unknown-field request bodies", async () => {
    const admin = await createUser("admin");
    const res = await adminRequest("post", "/api/admin/categories", admin.cookie)
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ hello: "world" }));
    expect([400, 422]).toContain(res.status);
  });
});

describe("GET /api/admin/categories", () => {
  it("lists active and inactive rows with meta, counts, search, status filter, sort and pagination", async () => {
    const admin = await createUser("admin");
    const alpha = await insertUpload({ ownerId: admin.userId });
    const beta = await insertUpload({ ownerId: admin.userId });
    const gamma = await insertUpload({ ownerId: admin.userId });
    const delta = await insertUpload({ ownerId: admin.userId });

    const a = await adminRequest("post", "/api/admin/categories", admin.cookie).send(
      baseCategoryBody(alpha.id, { name: "Alpha Plastic", pricePerKg: "25", active: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const b = await adminRequest("post", "/api/admin/categories", admin.cookie).send(
      baseCategoryBody(beta.id, { name: "Beta Paper", pricePerKg: "12", active: false }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const c = await adminRequest("post", "/api/admin/categories", admin.cookie).send(
      baseCategoryBody(gamma.id, { name: "Gamma (Glass)", pricePerKg: "8", active: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const d = await adminRequest("post", "/api/admin/categories", admin.cookie).send(
      baseCategoryBody(delta.id, { name: "Delta Metal", pricePerKg: "90", active: true }),
    );
    expect([a.status, b.status, c.status, d.status]).toEqual([201, 201, 201, 201]);

    // Default: newest first, page 1, limit 10.
    const defaults = await adminRequest("get", "/api/admin/categories", admin.cookie);
    expect(defaults.status).toBe(200);
    expect(defaults.headers["cache-control"]).toBe("no-store");
    expect(defaults.body.data.map((r: { name: string }) => r.name)).toEqual([
      "Delta Metal",
      "Gamma (Glass)",
      "Beta Paper",
      "Alpha Plastic",
    ]);
    expect(defaults.body.meta).toEqual({
      page: 1,
      limit: 10,
      total: 4,
      pages: 1,
      counts: { all: 4, active: 3, inactive: 1 },
    });

    // Search is case-insensitive and escapes regex metacharacters.
    const search = await adminRequest(
      "get",
      "/api/admin/categories?q=glASS",
      admin.cookie,
    );
    expect(search.body.data.map((r: { name: string }) => r.name)).toEqual(["Gamma (Glass)"]);
    expect(search.body.meta.total).toBe(1);
    expect(search.body.meta.counts).toEqual({ all: 4, active: 3, inactive: 1 });

    const parens = await adminRequest(
      "get",
      "/api/admin/categories?q=%28Glass%29",
      admin.cookie,
    );
    expect(parens.body.data.map((r: { name: string }) => r.name)).toEqual(["Gamma (Glass)"]);
    const regexAttempt = await adminRequest(
      "get",
      "/api/admin/categories?q=.*",
      admin.cookie,
    );
    expect(regexAttempt.body.data).toEqual([]);
    expect(regexAttempt.body.meta.total).toBe(0);

    // Search also matches slug and description.
    const byDescription = await adminRequest(
      "get",
      "/api/admin/categories?q=kitchen%20scraps",
      admin.cookie,
    );
    expect(byDescription.body.data).toHaveLength(4);

    // Active filter.
    const inactive = await adminRequest(
      "get",
      "/api/admin/categories?active=false",
      admin.cookie,
    );
    expect(inactive.body.data.map((r: { name: string }) => r.name)).toEqual(["Beta Paper"]);
    expect(inactive.body.meta.counts).toEqual({ all: 4, active: 3, inactive: 1 });
    const active = await adminRequest("get", "/api/admin/categories?active=true", admin.cookie);
    expect(active.body.data).toHaveLength(3);

    // Sorting whitelist (asc/desc).
    const byName = await adminRequest(
      "get",
      "/api/admin/categories?sortBy=name&sortOrder=asc",
      admin.cookie,
    );
    expect(byName.body.data.map((r: { name: string }) => r.name)).toEqual([
      "Alpha Plastic",
      "Beta Paper",
      "Delta Metal",
      "Gamma (Glass)",
    ]);
    const byPrice = await adminRequest(
      "get",
      "/api/admin/categories?sortBy=pricePerKgPoisha&sortOrder=desc",
      admin.cookie,
    );
    expect(byPrice.body.data.map((r: { pricePerKgPoisha: number }) => r.pricePerKgPoisha)).toEqual([
      9000, 2500, 1200, 800,
    ]);
    const oldest = await adminRequest(
      "get",
      "/api/admin/categories?sortBy=createdAt&sortOrder=asc",
      admin.cookie,
    );
    expect(oldest.body.data[0].name).toBe("Alpha Plastic");

    // Pagination.
    const page2 = await adminRequest(
      "get",
      "/api/admin/categories?sortBy=name&sortOrder=asc&page=2&limit=3",
      admin.cookie,
    );
    expect(page2.body.data.map((r: { name: string }) => r.name)).toEqual(["Gamma (Glass)"]);
    expect(page2.body.meta).toMatchObject({ page: 2, limit: 3, total: 4, pages: 2 });
    const beyond = await adminRequest(
      "get",
      "/api/admin/categories?page=4&limit=3",
      admin.cookie,
    );
    expect(beyond.body.data).toEqual([]);
    expect(beyond.body.meta).toMatchObject({ page: 4, pages: 2, total: 4 });

    // Soft-deleted rows disappear from the list and counts.
    const remove = await adminRequest(
      "delete",
      `/api/admin/categories/${a.body.data.id}`,
      admin.cookie,
    );
    expect(remove.status).toBe(200);
    const afterDelete = await adminRequest("get", "/api/admin/categories", admin.cookie);
    expect(afterDelete.body.meta).toEqual({
      page: 1,
      limit: 10,
      total: 3,
      pages: 1,
      counts: { all: 3, active: 2, inactive: 1 },
    });
  });

  it("rejects unsupported query params and out-of-range pagination", async () => {
    const admin = await createUser("admin");
    for (const query of [
      "?active=maybe",
      "?sortBy=slug",
      "?sortBy=password",
      "?sortOrder=up",
      "?page=0",
      "?page=10001",
      "?limit=51",
      "?limit=0",
      "?page=abc",
      "?unknown=1",
      "?q=" + "x".repeat(101),
    ]) {
      const res = await adminRequest("get", `/api/admin/categories${query}`, admin.cookie);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("GET /api/admin/categories/:id", () => {
  it("returns active and inactive details, and 404 for missing, deleted or malformed ids", async () => {
    const admin = await createUser("admin");
    const { category } = await createCategoryViaApi(admin.cookie, admin.userId, {
      active: false,
    });

    const detail = await adminRequest(
      "get",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(detail.status).toBe(200);
    expect(detail.headers["cache-control"]).toBe("no-store");
    expect(detail.body.data).toMatchObject({
      id: category.id,
      name: category.name,
      slug: category.slug,
      active: false,
      inUse: false,
      acceptedExamples: category.acceptedExamples,
      image: category.image,
    });

    for (const id of [new ObjectId().toString(), "not-an-id", "123"]) {
      const res = await adminRequest("get", `/api/admin/categories/${id}`, admin.cookie);
      expect(res.status, id).toBe(404);
      expect(res.body.error.code).toBe("CATEGORY_NOT_FOUND");
    }

    await adminRequest("delete", `/api/admin/categories/${category.id}`, admin.cookie);
    const deleted = await adminRequest(
      "get",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(deleted.status).toBe(404);
    expect(deleted.body.error.code).toBe("CATEGORY_NOT_FOUND");
  });
});

describe("PATCH /api/admin/categories/:id", () => {
  it("edits fields partially, keeps the slug on rename, and refreshes the public catalog", async () => {
    const admin = await createUser("admin");
    const { category } = await createCategoryViaApi(admin.cookie, admin.userId);

    const rename = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ name: "Kitchen Scraps", description: "Updated description." });
    expect(rename.status).toBe(200);
    expect(rename.body.data).toMatchObject({
      id: category.id,
      name: "Kitchen Scraps",
      slug: category.slug,
      description: "Updated description.",
      pricePerKgPoisha: 750,
      acceptedExamples: category.acceptedExamples,
      active: true,
    });

    const priceAndExamples = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({
      pricePerKg: 12.5,
      acceptedExamples: ["Eggshells", "Coffee grounds"],
      active: false,
    });
    expect(priceAndExamples.status).toBe(200);
    expect(priceAndExamples.body.data).toMatchObject({
      name: "Kitchen Scraps",
      slug: category.slug,
      pricePerKgPoisha: 1250,
      pricePerKg: "12.50",
      acceptedExamples: ["Eggshells", "Coffee grounds"],
      active: false,
    });

    // Inactive categories disappear from the public catalog.
    expect((await request(app).get("/api/public/categories")).body.data).toEqual([]);
    expect(
      (await request(app).get(`/api/public/categories/${category.slug}`)).status,
    ).toBe(404);

    const reactivate = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ active: true });
    expect(reactivate.body.data.active).toBe(true);
    const publicDetail = await request(app).get(`/api/public/categories/${category.slug}`);
    expect(publicDetail.status).toBe(200);
    expect(publicDetail.body.data).toMatchObject({
      name: "Kitchen Scraps",
      pricePerKgPoisha: 1250,
      acceptedExamples: ["Eggshells", "Coffee grounds"],
    });
  });

  it("replaces the image with a new owned upload and orphans the previous upload", async () => {
    const admin = await createUser("admin");
    const { category, upload: originalUpload } = await createCategoryViaApi(
      admin.cookie,
      admin.userId,
    );
    const replacement = await insertUpload({ ownerId: admin.userId });

    const res = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ imageUploadId: replacement.id });
    expect(res.status).toBe(200);
    expect(res.body.data.image).toEqual({
      url: replacement.url,
      publicId: replacement.publicId,
    });

    const attachedNew = await getUpload(replacement.id);
    expect(attachedNew?.attachedTo).toMatchObject({ kind: "category" });
    expect(String(attachedNew?.attachedTo?.id)).toBe(category.id);
    expect(attachedNew?.orphanedAt).toBeNull();

    const old = await getUpload(originalUpload.id);
    expect(old?.orphanedAt).not.toBeNull();
    expect(old?.attachedTo).toBeNull();
    expect(old?.deleteUrl).toBe(originalUpload.deleteUrl);

    // Re-sending the currently attached upload is idempotent.
    const same = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ imageUploadId: replacement.id, pricePerKg: "9.99" });
    expect(same.status).toBe(200);
    expect(same.body.data.image).toEqual(res.body.data.image);
    expect(same.body.data.pricePerKgPoisha).toBe(999);
    expect((await getUpload(replacement.id))?.orphanedAt).toBeNull();

    const publicDetail = await request(app).get(`/api/public/categories/${category.slug}`);
    expect(publicDetail.body.data.image).toEqual(res.body.data.image);
  });

  it("rejects invalid edits, foreign uploads and uploads attached to another category", async () => {
    const admin = await createUser("admin");
    const otherAdmin = await createUser("admin");
    const { category } = await createCategoryViaApi(admin.cookie, admin.userId);
    const { category: otherCategory } = await createCategoryViaApi(
      otherAdmin.cookie,
      otherAdmin.userId,
    );
    const foreignUpload = await insertUpload({ ownerId: otherAdmin.userId });

    const empty = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({});
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe("VALIDATION_ERROR");
    expect(empty.body.error.fields[0].path).toBe("");

    const unknown = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ slug: "hijack" });
    expect(unknown.status).toBe(422);

    const invalidPrice = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ pricePerKg: "0.001" });
    expect(invalidPrice.status).toBe(422);
    expect(invalidPrice.body.error.fields[0].path).toBe("pricePerKg");

    const invalidExamples = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ acceptedExamples: [] });
    expect(invalidExamples.status).toBe(422);
    expect(invalidExamples.body.error.fields[0].path).toBe("acceptedExamples");

    // Uploads owned by another admin are invisible whether attached or not.
    const foreignUnattached = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ imageUploadId: foreignUpload.id });
    expect(foreignUnattached.status).toBe(404);
    expect(foreignUnattached.body.error.code).toBe("UPLOAD_NOT_FOUND");

    const foreignAttachedUpload = await insertUpload({
      ownerId: otherAdmin.userId,
      attachedTo: { kind: "category", id: new ObjectId(otherCategory.id), at: new Date() },
    });
    const foreignAttached = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ imageUploadId: foreignAttachedUpload.id });
    expect(foreignAttached.status).toBe(404);
    expect(foreignAttached.body.error.code).toBe("UPLOAD_NOT_FOUND");

    const ownAttached = await insertUpload({
      ownerId: admin.userId,
      attachedTo: { kind: "category", id: new ObjectId(otherCategory.id), at: new Date() },
    });
    const conflict = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ imageUploadId: ownAttached.id });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("UPLOAD_ALREADY_ATTACHED");

    const missing = await adminRequest(
      "patch",
      `/api/admin/categories/${new ObjectId().toString()}`,
      admin.cookie,
    ).send({ active: false });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("CATEGORY_NOT_FOUND");

    const malformed = await adminRequest(
      "patch",
      "/api/admin/categories/nope",
      admin.cookie,
    ).send({ active: false });
    expect(malformed.status).toBe(404);

    // None of the failed edits changed the row.
    const detail = await adminRequest(
      "get",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(detail.body.data).toMatchObject({
      name: category.name,
      pricePerKgPoisha: 750,
      active: true,
      image: category.image,
    });
  });

  it("does not orphan the current image when the upload id is unchanged but other fields fail", async () => {
    const admin = await createUser("admin");
    const { category } = await createCategoryViaApi(admin.cookie, admin.userId);
    const uploadId = category.image.publicId;
    const rows = await db
      .collection("uploads")
      .find({ publicId: uploadId })
      .toArray();
    expect(rows).toHaveLength(1);
    const attachedRow = rows[0];
    if (!attachedRow) throw new Error("expected the attached upload row");

    const res = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ pricePerKg: "bad", imageUploadId: attachedRow._id.toString() });
    expect(res.status).toBe(422);
    expect((await getUpload(attachedRow._id.toString()))?.orphanedAt).toBeNull();
  });
});

describe("DELETE /api/admin/categories/:id", () => {
  it("soft-deletes unused categories, hides them everywhere and releases the slug", async () => {
    const admin = await createUser("admin");
    const { category, upload } = await createCategoryViaApi(admin.cookie, admin.userId);

    const res = await adminRequest(
      "delete",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data).toEqual({ id: category.id, deleted: true });

    const stored = await db
      .collection("wastecategories")
      .findOne({ _id: new ObjectId(category.id) });
    expect(stored?.deletedAt).toBeInstanceOf(Date);
    expect(stored?.active).toBe(false);

    const orphaned = await getUpload(upload.id);
    expect(orphaned?.orphanedAt).not.toBeNull();
    expect(orphaned?.attachedTo).toBeNull();

    expect((await request(app).get("/api/public/categories")).body.data).toEqual([]);
    expect((await request(app).get(`/api/public/categories/${category.slug}`)).status).toBe(404);
    expect(
      (
        await adminRequest("get", `/api/admin/categories/${category.id}`, admin.cookie)
      ).status,
    ).toBe(404);
    const list = await adminRequest("get", "/api/admin/categories", admin.cookie);
    expect(list.body.data).toEqual([]);
    expect(list.body.meta.counts).toEqual({ all: 0, active: 0, inactive: 0 });

    // The slug is released once the row is soft-deleted.
    const recreated = await createCategoryViaApi(admin.cookie, admin.userId);
    expect(recreated.category.slug).toBe(category.slug);
    expect(recreated.category.id).not.toBe(category.id);

    // Second delete of the same id is a 404.
    const again = await adminRequest(
      "delete",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe("CATEGORY_NOT_FOUND");

    for (const id of [new ObjectId().toString(), "nope"]) {
      const missing = await adminRequest("delete", `/api/admin/categories/${id}`, admin.cookie);
      expect(missing.status).toBe(404);
    }
  });

  it("refuses (409 CATEGORY_IN_USE) to delete a category referenced by collection requests", async () => {
    const admin = await createUser("admin");
    const { category, upload } = await createCategoryViaApi(admin.cookie, admin.userId);
    await db.collection("collectionrequests").insertOne({
      requestNumber: "BS-2026-000001",
      status: "REQUESTED",
      items: [
        {
          _id: new ObjectId(),
          category: new ObjectId(category.id),
          categorySnapshot: { name: category.name, slug: category.slug },
          unitPricePoishaPerKg: category.pricePerKgPoisha,
          estimatedGrams: 2000,
        },
      ],
    });

    const detail = await adminRequest(
      "get",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(detail.body.data.inUse).toBe(true);

    const list = await adminRequest("get", "/api/admin/categories", admin.cookie);
    expect(list.body.data[0]).toMatchObject({ id: category.id, inUse: true });

    const blocked = await adminRequest(
      "delete",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("CATEGORY_IN_USE");
    expect(blocked.body.error.message).toMatch(/deactivate/i);

    const stored = await db
      .collection("wastecategories")
      .findOne({ _id: new ObjectId(category.id) });
    expect(stored?.deletedAt).toBeNull();
    expect((await getUpload(upload.id))?.orphanedAt).toBeNull();
    expect((await request(app).get(`/api/public/categories/${category.slug}`)).status).toBe(200);

    // Deactivating a referenced category is allowed and hides it from the public catalog.
    const deactivate = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ active: false });
    expect(deactivate.status).toBe(200);
    expect(deactivate.body.data).toMatchObject({ active: false, inUse: true });
    expect((await request(app).get(`/api/public/categories/${category.slug}`)).status).toBe(404);
    // The stored request snapshot is untouched.
    const requestRow = await db
      .collection("collectionrequests")
      .findOne({ requestNumber: "BS-2026-000001" });
    expect(requestRow?.items?.[0]?.categorySnapshot?.name).toBe(category.name);

    // Editing other fields of an in-use category still works.
    const rename = await adminRequest(
      "patch",
      `/api/admin/categories/${category.id}`,
      admin.cookie,
    ).send({ name: "Kitchen Scraps Renamed" });
    expect(rename.status).toBe(200);
    expect(rename.body.data.inUse).toBe(true);
  });
});
